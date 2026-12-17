import * as crypto from "crypto";
import { isSslMode } from "./ssl";
import { CONNECTION_COLORS, ConnColor, ConnectionConfig, DbType, SslConfig } from "./types";

const FORMAT = "zeqs-database-client/connections";
const TYPES: DbType[] = ["postgres", "mysql", "sqlite"];

/** JSON text for a connection list. Passwords and key passphrases are never included. */
export function exportConnections(list: ConnectionConfig[]): string {
  const connections = list.map(({ id: _id, ...rest }) => rest);
  return JSON.stringify({ format: FORMAT, version: 1, connections }, null, 2) + "\n";
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

function parseSsl(v: unknown): boolean | SslConfig | undefined {
  if (v === true) return true;
  if (!v || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  if (!isSslMode(o.mode)) return undefined;
  return { mode: o.mode, caFile: str(o.caFile), certFile: str(o.certFile), keyFile: str(o.keyFile) };
}

/** Reads an exported file. Unknown fields are dropped; every entry gets a new id. Throws on a file that is not an export. */
export function parseConnections(text: string): ConnectionConfig[] {
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("The file is not valid JSON");
  }
  const items: unknown[] = Array.isArray(data) ? data : data?.format === FORMAT && Array.isArray(data.connections) ? data.connections : [];
  if (!items.length && !(data?.format === FORMAT)) throw new Error("This is not a connection export from this extension");
  const out: ConnectionConfig[] = [];
  for (const raw of items) {
    const o = raw as Record<string, unknown>;
    if (!o || typeof o !== "object" || !TYPES.includes(o.type as DbType)) continue;
    const type = o.type as DbType;
    const cfg: ConnectionConfig = {
      id: crypto.randomUUID(),
      name: str(o.name) ?? "Imported connection",
      type,
      group: str(o.group),
      color: typeof o.color === "string" && o.color in CONNECTION_COLORS ? (o.color as ConnColor) : undefined,
      readOnly: o.readOnly === true ? true : undefined,
    };
    if (type === "sqlite") {
      cfg.file = str(o.file);
      if (!cfg.file) continue;
    } else {
      cfg.host = str(o.host) ?? "localhost";
      cfg.port = typeof o.port === "number" && o.port > 0 && o.port < 65536 ? Math.floor(o.port) : undefined;
      cfg.user = str(o.user);
      cfg.database = str(o.database);
      cfg.ssl = parseSsl(o.ssl);
    }
    out.push(cfg);
  }
  return out;
}

/** True when two connections point at the same place, ignoring id, color and group. */
export function sameTarget(a: ConnectionConfig, b: ConnectionConfig): boolean {
  return (
    a.type === b.type &&
    a.name === b.name &&
    (a.host ?? "") === (b.host ?? "") &&
    (a.port ?? 0) === (b.port ?? 0) &&
    (a.user ?? "") === (b.user ?? "") &&
    (a.database ?? "") === (b.database ?? "") &&
    (a.file ?? "") === (b.file ?? "")
  );
}
