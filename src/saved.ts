import * as crypto from "crypto";
import * as vscode from "vscode";

export interface SavedQuery {
  id: string;
  connectionId: string;
  name: string;
  sql: string;
}

const KEY = "dbclient.savedQueries";

/** Named queries kept per connection and listed under it in the tree. */
export class SavedQueries {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;

  constructor(private readonly ctx: vscode.ExtensionContext) {}

  private all(): SavedQuery[] {
    return this.ctx.globalState.get<SavedQuery[]>(KEY, []);
  }

  list(connectionId: string): SavedQuery[] {
    return this.all()
      .filter((q) => q.connectionId === connectionId)
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  }

  private async write(next: SavedQuery[]): Promise<void> {
    await this.ctx.globalState.update(KEY, next);
    this.emitter.fire();
  }

  add(connectionId: string, name: string, sql: string): Promise<void> {
    return this.write([...this.all(), { id: crypto.randomUUID(), connectionId, name, sql }]);
  }

  rename(id: string, name: string): Promise<void> {
    return this.write(this.all().map((q) => (q.id === id ? { ...q, name } : q)));
  }

  remove(id: string): Promise<void> {
    return this.write(this.all().filter((q) => q.id !== id));
  }

  removeForConnection(connectionId: string): Promise<void> {
    return this.write(this.all().filter((q) => q.connectionId !== connectionId));
  }
}
