import * as mysql from "mysql2/promise";
import { ColumnInfo, ConnectionConfig, ConstraintInfo, DbObject, IndexInfo, Diagram, Driver, QueryResult, TableStats } from "../types";
import { buildSslOptions } from "../ssl";
import { cell, groupRelations } from "../util";

const SYSTEM_DBS = new Set(["information_schema", "mysql", "performance_schema", "sys"]);

export class MySqlDriver implements Driver {
  readonly hasSchemas = true;
  private pool: mysql.Pool;
  private readonly active = new Set<mysql.PoolConnection>();
  private readonly queryTimeoutMs: number;

  constructor(cfg: ConnectionConfig, password: string, sslKeyPassphrase?: string, connectTimeoutMs = 10000, queryTimeoutMs = 0) {
    this.queryTimeoutMs = queryTimeoutMs;
    this.pool = mysql.createPool({
      host: cfg.host || "localhost",
      port: cfg.port ?? 3306,
      user: cfg.user || undefined,
      password: password || undefined,
      database: cfg.database || undefined,
      ssl: buildSslOptions(cfg, sslKeyPassphrase) as mysql.PoolOptions["ssl"],
      multipleStatements: true,
      connectionLimit: 3,
      connectTimeout: connectTimeoutMs,
      enableKeepAlive: true,
      supportBigNumbers: true,
      bigNumberStrings: true,
    });
  }

  quote(id: string): string {
    return `\`${id.replace(/`/g, "``")}\``;
  }

  async tableStats(table: string, schema?: string): Promise<TableStats> {
    const [rows] = await this.pool.query<any[]>(
      "select table_rows as n, data_length + index_length as bytes from information_schema.tables where table_schema = ? and table_name = ?",
      [schema, table]
    );
    const r = rows[0];
    if (!r) return {};
    // InnoDB reports an estimate for table_rows.
    return { rows: r.n === null ? undefined : Number(r.n), approx: true, bytes: r.bytes === null ? undefined : Number(r.bytes) };
  }

  async listSchemas(): Promise<string[]> {
    const [rows] = await this.pool.query<any[]>("select schema_name as name from information_schema.schemata order by 1");
    return rows.map((r) => r.name as string).filter((n) => !SYSTEM_DBS.has(n.toLowerCase()));
  }

  async listObjects(schema?: string): Promise<DbObject[]> {
    const [rows] = await this.pool.query<any[]>(
      "select table_name as name, table_type as type from information_schema.tables where table_schema = ? order by 1",
      [schema]
    );
    return rows.map((r) => ({ name: r.name, kind: r.type === "VIEW" ? "view" : "table" }));
  }

  async listColumns(table: string, schema?: string): Promise<ColumnInfo[]> {
    const [rows] = await this.pool.query<any[]>(
      `select column_name as name, column_type as type, is_nullable as nullable, column_key as ckey
       from information_schema.columns where table_schema = ? and table_name = ? order by ordinal_position`,
      [schema, table]
    );
    return rows.map((r) => ({
      name: r.name,
      type: r.type,
      nullable: r.nullable === "YES",
      primaryKey: r.ckey === "PRI",
    }));
  }

  async listIndexes(table: string, schema?: string): Promise<IndexInfo[]> {
    const [rows] = await this.pool.query<any[]>(
      `select index_name as name, non_unique as nu, group_concat(column_name order by seq_in_index) as cols
       from information_schema.statistics where table_schema = ? and table_name = ?
       group by index_name, non_unique order by index_name = 'PRIMARY' desc, index_name`,
      [schema, table]
    );
    return rows.map((r) => ({ name: r.name, columns: String(r.cols ?? "").split(",").filter(Boolean), unique: Number(r.nu) === 0, primary: r.name === "PRIMARY" }));
  }

  async listConstraints(table: string, schema?: string): Promise<ConstraintInfo[]> {
    const [types] = await this.pool.query<any[]>(
      "select constraint_name as name, constraint_type as type from information_schema.table_constraints where table_schema = ? and table_name = ? order by field(constraint_type, 'PRIMARY KEY', 'UNIQUE', 'FOREIGN KEY', 'CHECK'), constraint_name",
      [schema, table]
    );
    const [keys] = await this.pool.query<any[]>(
      `select constraint_name as name, group_concat(column_name order by ordinal_position) as cols,
              referenced_table_name as rt, group_concat(referenced_column_name order by ordinal_position) as rc
       from information_schema.key_column_usage where table_schema = ? and table_name = ?
       group by constraint_name, referenced_table_name`,
      [schema, table]
    );
    const byName = new Map(keys.map((k) => [k.name, k]));
    const kind = (t: string): ConstraintInfo["kind"] => (t === "PRIMARY KEY" ? "primary key" : t === "UNIQUE" ? "unique" : t === "FOREIGN KEY" ? "foreign key" : t === "CHECK" ? "check" : "other");
    return types.map((t) => {
      const k = byName.get(t.name);
      const cols = k ? `(${String(k.cols).split(",").join(", ")})` : "";
      const definition = k?.rt ? `${cols} REFERENCES ${k.rt} (${String(k.rc).split(",").join(", ")})` : cols;
      return { name: t.name, kind: kind(t.type), definition };
    });
  }

  async getDiagram(schema?: string): Promise<Diagram> {
    const objs = await this.listObjects(schema);
    const [cols] = await this.pool.query<any[]>(
      `select table_name as tbl, column_name as name, column_type as type, is_nullable as nullable, column_key as ckey
       from information_schema.columns where table_schema = ? order by table_name, ordinal_position`,
      [schema]
    );
    const byTable = new Map<string, ColumnInfo[]>();
    for (const x of cols) {
      const list = byTable.get(x.tbl) ?? [];
      list.push({ name: x.name, type: x.type, nullable: x.nullable === "YES", primaryKey: x.ckey === "PRI" });
      byTable.set(x.tbl, list);
    }
    const [fks] = await this.pool.query<any[]>(
      `select constraint_name as name, table_name as tbl, column_name as col,
              referenced_table_name as rtbl, referenced_column_name as rcol
       from information_schema.key_column_usage
       where table_schema = ? and referenced_table_schema = ? and referenced_table_name is not null
       order by table_name, constraint_name, ordinal_position`,
      [schema, schema]
    );
    return {
      tables: objs.map((o) => ({ name: o.name, kind: o.kind, columns: byTable.get(o.name) ?? [] })),
      relations: groupRelations(
        fks.map((r) => ({ name: r.name, table: r.tbl, column: r.col, refTable: r.rtbl, refColumn: r.rcol }))
      ),
    };
  }

  async getDdl(schema?: string, table?: string): Promise<string> {
    const objs = (await this.listObjects(schema)).filter((o) => !table || o.name === table);
    // Tables first so views can reference them.
    objs.sort((a, b) => Number(a.kind === "view") - Number(b.kind === "view"));
    const parts: string[] = [];
    if (!table && schema) {
      parts.push(`CREATE DATABASE IF NOT EXISTS ${this.quote(schema)};\nUSE ${this.quote(schema)};`);
    }
    for (const o of objs) {
      const qn = (schema ? `${this.quote(schema)}.` : "") + this.quote(o.name);
      const [rows] = await this.pool.query<any[]>(`SHOW CREATE ${o.kind === "view" ? "VIEW" : "TABLE"} ${qn}`);
      const sql = rows[0]?.["Create Table"] ?? rows[0]?.["Create View"];
      if (sql) parts.push(`${sql};`);
    }
    return parts.join("\n\n");
  }

  async cancelRunning(): Promise<void> {
    for (const conn of [...this.active]) await this.pool.query("KILL QUERY ?", [conn.threadId]).catch(() => {});
  }

  async runBatch(statements: string[]): Promise<number> {
    const conn = await this.pool.getConnection();
    let affected = 0;
    try {
      await conn.beginTransaction();
      for (const s of statements) {
        const [res] = (await conn.query(s)) as [any, unknown];
        affected += res?.affectedRows ?? 0;
      }
      await conn.commit();
      return affected;
    } catch (e) {
      await conn.rollback().catch(() => {});
      throw e;
    } finally {
      conn.release();
    }
  }

  async query(sql: string, maxRows: number): Promise<QueryResult> {
    const t = Date.now();
    const conn = await this.pool.getConnection();
    this.active.add(conn);
    let res: any;
    let fields: any;
    try {
      [res, fields] = (await conn.query({ sql, rowsAsArray: true, timeout: this.queryTimeoutMs > 0 ? this.queryTimeoutMs : undefined })) as [any, any];
      conn.release();
    } catch (e) {
      // After a client-side timeout the statement may still run; stop it and drop the connection.
      if ((e as { code?: string }).code === "PROTOCOL_SEQUENCE_TIMEOUT") {
        await this.pool.query("KILL QUERY ?", [conn.threadId]).catch(() => {});
        conn.destroy();
        throw new Error(`Query timed out after ${Math.round(this.queryTimeoutMs / 1000)} s (dbclient.queryTimeoutSeconds)`);
      }
      conn.release();
      throw e;
    } finally {
      this.active.delete(conn);
    }
    const elapsedMs = Date.now() - t;

    // With multipleStatements, results/fields are parallel arrays (one entry per statement).
    const isMulti =
      Array.isArray(res) &&
      (fields === undefined ||
        (Array.isArray(fields) && fields.every((f: unknown) => f === undefined || Array.isArray(f))));
    const results: any[] = isMulti ? res : [res];
    const fieldSets: any[] = isMulti ? fields ?? [] : [fields];

    let idx = -1;
    for (let i = results.length - 1; i >= 0; i--) {
      if (Array.isArray(fieldSets[i])) {
        idx = i;
        break;
      }
    }
    if (idx < 0) {
      const last = results[results.length - 1];
      return { columns: [], rows: [], affected: last?.affectedRows ?? 0, elapsedMs };
    }
    const rows: unknown[][] = results[idx];
    return {
      columns: fieldSets[idx].map((f: { name: string }) => f.name),
      rows: rows.slice(0, maxRows).map((row) => row.map(cell)),
      elapsedMs,
      truncated: rows.length > maxRows,
    };
  }

  async close(): Promise<void> {
    await this.pool.end().catch(() => {});
  }
}
