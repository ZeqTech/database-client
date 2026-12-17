import * as fs from "fs";
import * as path from "path";
import initSqlJs, { Database, SqlJsStatic } from "sql.js";
import { ColumnInfo, ConnectionConfig, ConstraintInfo, DbObject, IndexInfo, Diagram, Driver, QueryResult, Relation, TableStats } from "../types";
import { cell } from "../util";

let sqlJs: Promise<SqlJsStatic> | undefined;
function loadSqlJs(): Promise<SqlJsStatic> {
  // The wasm file is copied next to the bundle by esbuild.js.
  sqlJs ??= initSqlJs({ locateFile: (f) => path.join(__dirname, f) });
  return sqlJs;
}

const READ_ONLY = /^\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/|\s)*(select|explain)\b/i;

/** SQLite through sql.js (pure wasm: no native build per Electron version). The file is rewritten after any statement that may change it. */
export class SqliteDriver implements Driver {
  readonly hasSchemas = false;
  private db?: Database;
  private mtime = 0;
  private file: string;

  constructor(cfg: ConnectionConfig) {
    if (!cfg.file) throw new Error("No SQLite file configured");
    this.file = cfg.file;
  }

  quote(id: string): string {
    return `"${id.replace(/"/g, '""')}"`;
  }

  /** (Re)loads the file when it changed on disk. */
  private async open(): Promise<Database> {
    const mtime = fs.existsSync(this.file) ? fs.statSync(this.file).mtimeMs : 0;
    if (!this.db || mtime !== this.mtime) {
      const SQL = await loadSqlJs();
      this.db?.close();
      this.db = mtime ? new SQL.Database(fs.readFileSync(this.file)) : new SQL.Database();
      this.mtime = mtime;
    }
    return this.db;
  }

  private async rows(sql: string, params: (string | number)[] = []): Promise<Record<string, unknown>[]> {
    const db = await this.open();
    const stmt = db.prepare(sql);
    try {
      stmt.bind(params);
      const out: Record<string, unknown>[] = [];
      while (stmt.step()) out.push(stmt.getAsObject());
      return out;
    } finally {
      stmt.free();
    }
  }

  async tableStats(table: string): Promise<TableStats> {
    const r = await this.rows(`select count(*) as n from ${this.quote(table)}`);
    return { rows: Number(r[0]?.n ?? 0) };
  }

  async listSchemas(): Promise<string[]> {
    return [];
  }

  async listObjects(): Promise<DbObject[]> {
    const r = await this.rows(
      "select name, type from sqlite_master where type in ('table','view') and name not like 'sqlite\\_%' escape '\\' order by name"
    );
    return r.map((x) => ({ name: String(x.name), kind: x.type === "view" ? "view" : "table" }));
  }

  async listColumns(table: string): Promise<ColumnInfo[]> {
    const r = await this.rows(`pragma table_info(${this.quote(table)})`);
    return r.map((x) => ({
      name: String(x.name),
      type: String(x.type ?? ""),
      nullable: !x.notnull,
      primaryKey: Number(x.pk) > 0,
    }));
  }

  async listIndexes(table: string): Promise<IndexInfo[]> {
    const list = await this.rows(`pragma index_list(${this.quote(table)})`);
    const out: IndexInfo[] = [];
    for (const i of list) {
      const cols = await this.rows(`pragma index_info(${this.quote(String(i.name))})`);
      out.push({ name: String(i.name), columns: cols.map((c) => String(c.name)), unique: Number(i.unique) === 1, primary: i.origin === "pk" });
    }
    return out;
  }

  async listConstraints(table: string): Promise<ConstraintInfo[]> {
    const out: ConstraintInfo[] = [];
    const cols = await this.listColumns(table);
    const pk = cols.filter((c) => c.primaryKey).map((c) => c.name);
    if (pk.length) out.push({ name: "PRIMARY KEY", kind: "primary key", definition: `(${pk.join(", ")})` });
    for (const i of await this.listIndexes(table)) {
      if (i.unique && !i.primary) out.push({ name: i.name, kind: "unique", definition: `(${i.columns.join(", ")})` });
    }
    const fks = await this.rows(`pragma foreign_key_list(${this.quote(table)})`);
    const byId = new Map<number, { table: string; from: string[]; to: string[] }>();
    for (const f of fks) {
      const g = byId.get(Number(f.id)) ?? { table: String(f.table), from: [], to: [] };
      g.from.push(String(f.from));
      if (f.to) g.to.push(String(f.to));
      byId.set(Number(f.id), g);
    }
    for (const [id, g] of byId) {
      out.push({ name: `fk_${table}_${id}`, kind: "foreign key", definition: `(${g.from.join(", ")}) REFERENCES ${g.table}${g.to.length ? ` (${g.to.join(", ")})` : ""}` });
    }
    return out;
  }

  async getDiagram(): Promise<Diagram> {
    const objs = await this.listObjects();
    const tables: Diagram["tables"] = [];
    const relations: Relation[] = [];
    const pkOf = new Map<string, string[]>();
    for (const o of objs) {
      const columns = await this.listColumns(o.name);
      tables.push({ name: o.name, kind: o.kind, columns });
      pkOf.set(o.name, columns.filter((c) => c.primaryKey).map((c) => c.name));
    }
    for (const o of objs.filter((x) => x.kind === "table")) {
      const rows = await this.rows(`pragma foreign_key_list(${this.quote(o.name)})`);
      const byId = new Map<number, Relation>();
      for (const r of rows) {
        const id = Number(r.id);
        let rel = byId.get(id);
        if (!rel) {
          rel = { name: `fk_${o.name}_${id}`, table: o.name, columns: [], refTable: String(r.table), refColumns: [] };
          byId.set(id, rel);
          relations.push(rel);
        }
        rel.columns.push(String(r.from));
        // `to` is null when the FK implicitly targets the parent's primary key.
        rel.refColumns.push(r.to ? String(r.to) : pkOf.get(rel.refTable)?.[rel.columns.length - 1] ?? "");
      }
    }
    return { tables, relations: relations.filter((r) => pkOf.has(r.refTable)) };
  }

  async getDdl(_schema?: string, table?: string): Promise<string> {
    const r = await this.rows(
      `select type, name, tbl_name, sql from sqlite_master
       where sql is not null and name not like 'sqlite\\_%' escape '\\'
       order by case type when 'table' then 0 when 'index' then 1 when 'view' then 2 else 3 end, name`
    );
    // For a single table keep its indexes and triggers; a view stands alone.
    return r
      .filter((x) => !table || x.name === table || (x.type !== "view" && x.tbl_name === table))
      .map((x) => `${String(x.sql).trim()};`)
      .join("\n\n");
  }

  async query(sql: string, maxRows: number): Promise<QueryResult> {
    const db = await this.open();
    const t = Date.now();
    const sets = db.exec(sql);
    const elapsedMs = Date.now() - t;
    // export() resets the change counter, so read it first.
    const modified = db.getRowsModified();
    if (!READ_ONLY.test(sql)) {
      fs.writeFileSync(this.file, Buffer.from(db.export()));
      this.mtime = fs.statSync(this.file).mtimeMs;
    }
    const last = sets[sets.length - 1];
    if (!last) {
      return { columns: [], rows: [], affected: modified, elapsedMs };
    }
    return {
      columns: last.columns,
      rows: last.values.slice(0, maxRows).map((row) => row.map(cell)),
      elapsedMs,
      truncated: last.values.length > maxRows,
    };
  }

  async runBatch(statements: string[]): Promise<number> {
    const db = await this.open();
    let affected = 0;
    db.exec("BEGIN");
    try {
      for (const s of statements) {
        db.exec(s);
        affected += db.getRowsModified();
      }
      db.exec("COMMIT");
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw e;
    }
    fs.writeFileSync(this.file, Buffer.from(db.export()));
    this.mtime = fs.statSync(this.file).mtimeMs;
    return affected;
  }

  async close(): Promise<void> {
    this.db?.close();
    this.db = undefined;
  }
}
