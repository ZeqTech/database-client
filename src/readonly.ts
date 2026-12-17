import { splitStatements } from "./util";
import { ColumnInfo, Driver } from "./types";

const READ_START = /^(select|show|explain|describe|desc|values|table|with|pragma)\b/i;
/** Keywords that make a statement write data or schema, even inside a CTE or a SELECT. */
const WRITES = /\b(insert|update|delete|merge|drop|alter|create|truncate|grant|revoke|into)\b/i;

export const strip = (s: string) => s.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, " ").trim();
/** Removes string literals and quoted identifiers so keywords inside them do not count. */
export const blank = (s: string) => s.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`/g, "''");

/** True when every statement in the text only reads. Conservative: anything unclear counts as a write. */
export function isReadOnlySql(sql: string): boolean {
  const spans = splitStatements(sql);
  if (!spans.length) return true;
  return spans.every(({ start, end }) => {
    const stmt = blank(strip(sql.slice(start, end))).replace(/;+\s*$/, "");
    if (!READ_START.test(stmt)) return false;
    if (/^pragma\b/i.test(stmt)) return !stmt.includes("=");
    // EXPLAIN ANALYZE actually runs the statement.
    if (/^explain\b/i.test(stmt)) return !/\banalyze\b/i.test(stmt) || isReadOnlySql(stmt.replace(/^explain\s*(\([^)]*\)|analyze)?/i, ""));
    return !WRITES.test(stmt);
  });
}

export const READ_ONLY_MESSAGE = "This connection is read-only. Turn off \"Read only\" in the connection details to make changes.";

/** Wraps a driver so statements that write are rejected while `isReadOnly()` is true (checked on every call, so editing the connection applies at once). */
export function readOnlyDriver(inner: Driver, isReadOnly: () => boolean): Driver {
  return {
    get hasSchemas() {
      return inner.hasSchemas;
    },
    quote: (id: string) => inner.quote(id),
    tableStats: (t: string, s?: string) => inner.tableStats(t, s),
    listDatabases: inner.listDatabases ? () => inner.listDatabases!() : undefined,
    listSchemas: () => inner.listSchemas(),
    listObjects: (s?: string) => inner.listObjects(s),
    listColumns: (t: string, s?: string): Promise<ColumnInfo[]> => inner.listColumns(t, s),
    listIndexes: (t: string, s?: string) => inner.listIndexes(t, s),
    listConstraints: (t: string, s?: string) => inner.listConstraints(t, s),
    getDiagram: (s?: string) => inner.getDiagram(s),
    getDdl: (s?: string, t?: string) => inner.getDdl(s, t),
    query: async (sql: string, max: number) => {
      if (isReadOnly() && !isReadOnlySql(sql)) throw new Error(READ_ONLY_MESSAGE);
      return inner.query(sql, max);
    },
    runBatch: async (statements: string[]) => {
      if (isReadOnly()) throw new Error(READ_ONLY_MESSAGE);
      return inner.runBatch(statements);
    },
    cancelRunning: inner.cancelRunning ? () => inner.cancelRunning!() : undefined,
    close: () => inner.close(),
  };
}
