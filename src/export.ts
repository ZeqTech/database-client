import { literal } from "./stage";
import { DbType } from "./types";

const tsvCell = (v: unknown) => (v === null || v === undefined ? "" : String(v).replace(/[\t\r\n]+/g, " "));

/** Tab-separated text, the format spreadsheets paste as cells. */
export function toTsv(columns: string[], rows: unknown[][], header = true): string {
  const lines = rows.map((r) => r.map(tsvCell).join("\t"));
  return (header ? [columns.join("\t"), ...lines] : lines).join("\n");
}

const csvCell = (v: unknown) => {
  if (v === null || v === undefined) return "";
  const s = String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function toCsv(columns: string[], rows: unknown[][]): string {
  return [columns, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

export function toJson(columns: string[], rows: unknown[][]): string {
  return JSON.stringify(rows.map((r) => Object.fromEntries(columns.map((c, i) => [c, r[i]]))), null, 2) + "\n";
}

/** One INSERT per row. `table` is already quoted. */
export function toInserts(type: DbType, table: string, quote: (id: string) => string, columns: string[], rows: unknown[][]): string {
  const cols = columns.map(quote).join(", ");
  return rows.map((r) => `INSERT INTO ${table} (${cols}) VALUES (${r.map((v) => literal(type, v)).join(", ")});`).join("\n");
}
