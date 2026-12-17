import { DbType } from "./types";

/** Staged edits of one table page, as sent by the table view. Keys are primary-key values by column name. */
export interface StagedChanges {
  updates: { key: Record<string, unknown>; set: Record<string, unknown> }[];
  deletes: { key: Record<string, unknown> }[];
  inserts: { values: Record<string, unknown> }[];
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Checks the shape of a message from the webview and that every column exists. Throws on anything unexpected. */
export function parseChanges(raw: unknown, columns: string[]): StagedChanges {
  if (!isObj(raw)) throw new Error("Invalid changes");
  const known = new Set(columns);
  const rec = (v: unknown): Record<string, unknown> => {
    if (!isObj(v)) throw new Error("Invalid changes");
    for (const [k, x] of Object.entries(v)) {
      if (!known.has(k)) throw new Error(`Unknown column "${k}"`);
      if (x !== null && !["string", "number", "boolean"].includes(typeof x)) throw new Error("Invalid value");
    }
    return v;
  };
  const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  return {
    updates: arr(raw.updates).map((u: any) => ({ key: rec(u?.key), set: rec(u?.set) })),
    deletes: arr(raw.deletes).map((d: any) => ({ key: rec(d?.key) })),
    inserts: arr(raw.inserts).map((i: any) => ({ values: rec(i?.values) })),
  };
}

export function literal(type: DbType, v: unknown): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "NULL";
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  let s = String(v);
  if (type === "mysql") s = s.replace(/\\/g, "\\\\");
  return `'${s.replace(/'/g, "''")}'`;
}

export function countChanges(c: StagedChanges): number {
  return c.updates.length + c.deletes.length + c.inserts.length;
}

/** SQL for the staged changes: updates, then deletes, then inserts. */
export function buildStatements(type: DbType, table: string, quote: (id: string) => string, c: StagedChanges): string[] {
  const lit = (v: unknown) => literal(type, v);
  const where = (key: Record<string, unknown>) => {
    const parts = Object.entries(key).map(([k, v]) => (v === null ? `${quote(k)} IS NULL` : `${quote(k)} = ${lit(v)}`));
    if (!parts.length) throw new Error("This table has no primary key, so rows cannot be matched");
    return parts.join(" AND ");
  };
  const out: string[] = [];
  for (const u of c.updates) {
    const set = Object.entries(u.set).map(([k, v]) => `${quote(k)} = ${lit(v)}`);
    if (set.length) out.push(`UPDATE ${table} SET ${set.join(", ")} WHERE ${where(u.key)}`);
  }
  for (const d of c.deletes) out.push(`DELETE FROM ${table} WHERE ${where(d.key)}`);
  for (const i of c.inserts) {
    const cols = Object.keys(i.values);
    if (!cols.length) out.push(type === "mysql" ? `INSERT INTO ${table} () VALUES ()` : `INSERT INTO ${table} DEFAULT VALUES`);
    else out.push(`INSERT INTO ${table} (${cols.map(quote).join(", ")}) VALUES (${cols.map((k) => lit(i.values[k])).join(", ")})`);
  }
  return out;
}
