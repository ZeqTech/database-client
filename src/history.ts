import * as vscode from "vscode";

export interface HistoryEntry {
  sql: string;
  at: number;
  ok: boolean;
}

const KEY = "dbclient.history";
const MAX_PER_CONNECTION = 100;

/** Statements run per connection, newest first. Kept in globalState (no passwords are involved). */
export class QueryHistory {
  constructor(private readonly ctx: vscode.ExtensionContext) {}

  private all(): Record<string, HistoryEntry[]> {
    return this.ctx.globalState.get<Record<string, HistoryEntry[]>>(KEY, {});
  }

  list(connectionId: string): HistoryEntry[] {
    return this.all()[connectionId] ?? [];
  }

  async add(connectionId: string, sql: string, ok: boolean): Promise<void> {
    const text = sql.trim();
    if (!text) return;
    const all = this.all();
    const rest = (all[connectionId] ?? []).filter((e) => e.sql !== text);
    all[connectionId] = [{ sql: text, at: Date.now(), ok }, ...rest].slice(0, MAX_PER_CONNECTION);
    await this.ctx.globalState.update(KEY, all);
  }

  async clear(connectionId: string): Promise<void> {
    const all = this.all();
    delete all[connectionId];
    await this.ctx.globalState.update(KEY, all);
  }
}

export function ago(at: number): string {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(at).toLocaleDateString();
}
