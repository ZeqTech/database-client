import * as vscode from "vscode";
import { ConnectionStore, describeConnectError, Sessions } from "./connections";
import { SavedQueries, SavedQuery } from "./saved";
import { formatBytes } from "./util";
import { CONNECTION_COLORS, ColumnInfo, ConnectionConfig, ConstraintInfo, DbObject, Driver, IndexInfo } from "./types";

export type DbNode =
  | { kind: "group"; name: string }
  | { kind: "connection"; cfg: ConnectionConfig }
  | { kind: "saved-folder"; cfg: ConnectionConfig }
  | { kind: "saved"; cfg: ConnectionConfig; query: SavedQuery }
  | { kind: "database"; cfg: ConnectionConfig; database: string }
  | { kind: "schema"; cfg: ConnectionConfig; schema: string }
  | { kind: "object"; cfg: ConnectionConfig; schema?: string; obj: DbObject }
  | { kind: "column"; cfg: ConnectionConfig; schema?: string; table: string; col: ColumnInfo }
  | { kind: "indexes"; cfg: ConnectionConfig; schema?: string; table: string }
  | { kind: "index"; cfg: ConnectionConfig; info: IndexInfo }
  | { kind: "constraints"; cfg: ConnectionConfig; schema?: string; table: string }
  | { kind: "constraint"; cfg: ConnectionConfig; info: ConstraintInfo }
  | { kind: "error"; cfg: ConnectionConfig; message: string };

const TYPE_LABEL = { postgres: "PostgreSQL", mysql: "MySQL", sqlite: "SQLite" } as const;

const DRAG_MIME = "application/vnd.code.tree.dbclient.connections";
const byName = (a: ConnectionConfig, b: ConnectionConfig) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" });

const CONNECTION_SCHEME = "dbclient-connection";
const connectionUri = (id: string) => vscode.Uri.from({ scheme: CONNECTION_SCHEME, path: `/${id}` });

/** Green dot badge and green name on connections that currently hold an open session. */
export class ConnectionDecorations implements vscode.FileDecorationProvider {
  private readonly emitter = new vscode.EventEmitter<vscode.Uri[]>();
  readonly onDidChangeFileDecorations = this.emitter.event;

  constructor(private readonly sessions: Sessions) {
    sessions.onDidChangeConnected((id) => this.emitter.fire([connectionUri(id)]));
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== CONNECTION_SCHEME || !this.sessions.isConnected(uri.path.slice(1))) return undefined;
    return new vscode.FileDecoration("●", "Connected", new vscode.ThemeColor("charts.green"));
  }
}

export class DbTreeProvider implements vscode.TreeDataProvider<DbNode>, vscode.TreeDragAndDropController<DbNode> {
  readonly dragMimeTypes = [DRAG_MIME];
  readonly dropMimeTypes = [DRAG_MIME];

  private readonly connectionNodes = new Map<string, DbNode>();
  private filterText = "";
  private readonly emitter = new vscode.EventEmitter<DbNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  constructor(private readonly store: ConnectionStore, private readonly sessions: Sessions, private readonly saved: SavedQueries) {
    store.onDidChange(() => this.refresh());
    saved.onDidChange(() => this.refresh());
    // Re-render a node when it connects so its Close button appears (disconnects refresh via the command).
    sessions.onDidChangeConnected((id) => {
      // VS Code finds the element by object identity, so pass the node instance it was given.
      const node = this.connectionNodes.get(id);
      if (node && sessions.isConnected(id)) this.refresh(node);
    });
  }

  get filter(): string {
    return this.filterText;
  }

  /** Shows only connections whose name, group, host, database or file contains every word typed. */
  setFilter(text: string): void {
    this.filterText = text.trim();
    this.refresh();
  }

  private visible(): ConnectionConfig[] {
    const words = this.filterText.toLowerCase().split(/\s+/).filter(Boolean);
    const all = this.store.list();
    if (!words.length) return all;
    return all.filter((c) => {
      const hay = [c.name, c.group, c.host, c.database, c.file, c.type].filter(Boolean).join(" ").toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }

  private connectionNode(cfg: ConnectionConfig): DbNode {
    const node: DbNode = { kind: "connection", cfg };
    this.connectionNodes.set(cfg.id, node);
    return node;
  }

  refresh(node?: DbNode): void {
    this.emitter.fire(node);
  }

  /** Dragging connections onto a group (or another connection) moves them there; onto empty space ungroups. */
  handleDrag(source: readonly DbNode[], data: vscode.DataTransfer): void {
    const ids = source.flatMap((n) => (n.kind === "connection" ? [n.cfg.id] : []));
    if (ids.length) data.set(DRAG_MIME, new vscode.DataTransferItem(ids));
  }

  async handleDrop(target: DbNode | undefined, data: vscode.DataTransfer): Promise<void> {
    const item = data.get(DRAG_MIME);
    if (!item) return;
    let group: string | undefined;
    if (target?.kind === "group") group = target.name;
    else if (target?.kind === "connection") group = target.cfg.group;
    else if (target) return;
    const ids: string[] = item.value;
    const moved = this.store.list().filter((c) => ids.includes(c.id)).map((c) => ({ ...c, group }));
    if (moved.length) await this.store.saveMany(moved);
  }

  getTreeItem(n: DbNode): vscode.TreeItem {
    switch (n.kind) {
      case "group": {
        const item = new vscode.TreeItem(n.name, vscode.TreeItemCollapsibleState.Expanded);
        item.id = `group:${n.name}`;
        item.iconPath = new vscode.ThemeIcon("folder");
        item.description = String(this.visible().filter((c) => c.group === n.name).length);
        item.contextValue = "group";
        return item;
      }
      case "connection": {
        const item = new vscode.TreeItem(n.cfg.name, vscode.TreeItemCollapsibleState.Collapsed);
        // The epoch changes on Disconnect, which makes VS Code rebuild the node collapsed instead of re-expanding (and silently reconnecting).
        item.id = `connection:${n.cfg.id}:${this.sessions.epoch(n.cfg.id)}`;
        const where = n.cfg.type === "sqlite" ? n.cfg.file : `${n.cfg.host || "localhost"}`;
        item.description = `${TYPE_LABEL[n.cfg.type]} · ${where}`;
        const connected = this.sessions.isConnected(n.cfg.id);
        const color = n.cfg.color ? CONNECTION_COLORS[n.cfg.color].themeColor : undefined;
        // Open: plug icon, green name and a dot badge (see ConnectionDecorations). Closed: dimmed database icon.
        item.iconPath = connected
          ? new vscode.ThemeIcon("plug", new vscode.ThemeColor(color ?? "charts.green"))
          : new vscode.ThemeIcon("database", new vscode.ThemeColor(color ?? "disabledForeground"));
        item.resourceUri = connectionUri(n.cfg.id);
        item.contextValue = connected ? "connection-open" : "connection";
        item.tooltip = `${n.cfg.name}\n${TYPE_LABEL[n.cfg.type]} · ${where}\n${connected ? "Connected" : "Not connected (expand to connect)"}`;
        return item;
      }
      case "saved-folder": {
        const count = this.saved.list(n.cfg.id).length;
        const item = new vscode.TreeItem("Saved queries", vscode.TreeItemCollapsibleState.Collapsed);
        item.id = `saved:${n.cfg.id}:${this.sessions.epoch(n.cfg.id)}`;
        item.description = String(count);
        item.iconPath = new vscode.ThemeIcon("bookmark");
        item.contextValue = "saved-folder";
        return item;
      }
      case "saved": {
        const item = new vscode.TreeItem(n.query.name, vscode.TreeItemCollapsibleState.None);
        item.iconPath = new vscode.ThemeIcon("file-code");
        item.tooltip = new vscode.MarkdownString().appendCodeblock(n.query.sql.slice(0, 600), "sql");
        item.contextValue = "saved";
        item.command = { command: "dbclient.openSaved", title: "Open Saved Query", arguments: [n] };
        return item;
      }
      case "database": {
        const item = new vscode.TreeItem(
          n.database,
          n.database === n.cfg.database ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed
        );
        item.iconPath = new vscode.ThemeIcon("database");
        item.contextValue = "database";
        return item;
      }
      case "schema": {
        const item = new vscode.TreeItem(
          n.schema,
          n.schema === "public" ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed
        );
        item.iconPath = new vscode.ThemeIcon("symbol-namespace");
        item.contextValue = "schema";
        return item;
      }
      case "object": {
        const item = new vscode.TreeItem(n.obj.name, vscode.TreeItemCollapsibleState.Collapsed);
        item.iconPath = new vscode.ThemeIcon(n.obj.kind === "view" ? "eye" : "table");
        item.contextValue = n.obj.kind;
        item.tooltip = n.obj.kind === "view" ? `${n.obj.name} (view)` : `${n.obj.name} (table)`;
        item.command = { command: "dbclient.openTable", title: "Open Table Data", arguments: [n] };
        return item;
      }
      case "column": {
        const item = new vscode.TreeItem(n.col.name, vscode.TreeItemCollapsibleState.None);
        item.description = `${n.col.type}${n.col.nullable ? "" : " not null"}`;
        item.iconPath = new vscode.ThemeIcon(n.col.primaryKey ? "key" : "symbol-field");
        item.contextValue = "column";
        return item;
      }
      case "indexes":
      case "constraints": {
        const isIndexes = n.kind === "indexes";
        const item = new vscode.TreeItem(isIndexes ? "Indexes" : "Constraints", vscode.TreeItemCollapsibleState.Collapsed);
        item.iconPath = new vscode.ThemeIcon(isIndexes ? "list-tree" : "lock");
        item.contextValue = n.kind;
        return item;
      }
      case "index": {
        const item = new vscode.TreeItem(n.info.name, vscode.TreeItemCollapsibleState.None);
        item.description = `${n.info.columns.join(", ")}${n.info.primary ? " · primary" : n.info.unique ? " · unique" : ""}`;
        item.iconPath = new vscode.ThemeIcon(n.info.primary ? "key" : "symbol-key");
        item.tooltip = n.info.definition ?? `${n.info.name} (${n.info.columns.join(", ")})`;
        item.contextValue = "index";
        return item;
      }
      case "constraint": {
        const item = new vscode.TreeItem(n.info.name, vscode.TreeItemCollapsibleState.None);
        item.description = `${n.info.kind}${n.info.definition ? ` · ${n.info.definition}` : ""}`;
        item.iconPath = new vscode.ThemeIcon(n.info.kind === "foreign key" ? "references" : n.info.kind === "primary key" ? "key" : "shield");
        item.tooltip = `${n.info.name}\n${n.info.kind} ${n.info.definition}`.trim();
        item.contextValue = "constraint";
        return item;
      }
      case "error": {
        const item = new vscode.TreeItem(n.message, vscode.TreeItemCollapsibleState.None);
        item.iconPath = new vscode.ThemeIcon("error", new vscode.ThemeColor("errorForeground"));
        item.tooltip = n.message;
        item.contextValue = "error";
        return item;
      }
    }
  }

  /** Adds row count and size to a table's tooltip when it is first hovered. */
  async resolveTreeItem(item: vscode.TreeItem, n: DbNode): Promise<vscode.TreeItem> {
    if (n.kind !== "object" || n.obj.kind !== "table") return item;
    try {
      const d = await this.sessions.get(n.cfg.id, n.cfg.database);
      const s = await d.tableStats(n.obj.name, n.schema);
      const parts = [`${n.obj.name} (table)`];
      if (s.rows !== undefined) parts.push(`${s.approx ? "about " : ""}${Math.round(s.rows).toLocaleString()} rows`);
      if (s.bytes !== undefined) parts.push(formatBytes(s.bytes));
      item.tooltip = parts.join("\n");
    } catch {
      // The tooltip stays as it was.
    }
    return item;
  }

  async getChildren(n?: DbNode): Promise<DbNode[]> {
    if (!n || n.kind === "group") {
      const all = this.visible().sort(byName);
      if (n) return all.filter((c) => c.group === n.name).map((cfg) => this.connectionNode(cfg));
      const groups = [...new Set(all.flatMap((c) => (c.group ? [c.group] : [])))].sort((a, b) =>
        a.localeCompare(b, undefined, { sensitivity: "base" })
      );
      return [
        ...groups.map((name): DbNode => ({ kind: "group", name })),
        ...all.filter((c) => !c.group).map((cfg) => this.connectionNode(cfg)),
      ];
    }
    let session: Promise<Driver> | undefined;
    try {
      switch (n.kind) {
        case "connection": {
          session = this.sessions.get(n.cfg.id);
          const d = await session;
          const folder: DbNode[] = this.saved.list(n.cfg.id).length ? [{ kind: "saved-folder", cfg: n.cfg }] : [];
          if (d.listDatabases) {
            const dbs = await d.listDatabases();
            this.sessions.markConnected(n.cfg.id);
            return [...folder, ...dbs.map((database): DbNode => ({ kind: "database", cfg: { ...n.cfg, database }, database }))];
          }
          if (d.hasSchemas) {
            const schemas = await d.listSchemas();
            this.sessions.markConnected(n.cfg.id);
            return [...folder, ...schemas.map((schema): DbNode => ({ kind: "schema", cfg: n.cfg, schema }))];
          }
          const objs = await d.listObjects();
          this.sessions.markConnected(n.cfg.id);
          return [...folder, ...objs.map((obj): DbNode => ({ kind: "object", cfg: n.cfg, obj }))];
        }
        case "saved-folder":
          return this.saved.list(n.cfg.id).map((query): DbNode => ({ kind: "saved", cfg: n.cfg, query }));
        case "database": {
          const d = await this.sessions.get(n.cfg.id, n.database);
          const schemas = await d.listSchemas();
          return schemas.map((schema) => ({ kind: "schema", cfg: n.cfg, schema }));
        }
        case "schema": {
          const d = await this.sessions.get(n.cfg.id, n.cfg.database);
          const objs = await d.listObjects(n.schema);
          return objs.map((obj) => ({ kind: "object", cfg: n.cfg, schema: n.schema, obj }));
        }
        case "object": {
          const d = await this.sessions.get(n.cfg.id, n.cfg.database);
          const cols = await d.listColumns(n.obj.name, n.schema);
          const columns = cols.map((col): DbNode => ({ kind: "column", cfg: n.cfg, schema: n.schema, table: n.obj.name, col }));
          if (n.obj.kind !== "table") return columns;
          return [
            ...columns,
            { kind: "indexes", cfg: n.cfg, schema: n.schema, table: n.obj.name },
            { kind: "constraints", cfg: n.cfg, schema: n.schema, table: n.obj.name },
          ];
        }
        case "indexes": {
          const d = await this.sessions.get(n.cfg.id, n.cfg.database);
          return (await d.listIndexes(n.table, n.schema)).map((info): DbNode => ({ kind: "index", cfg: n.cfg, info }));
        }
        case "constraints": {
          const d = await this.sessions.get(n.cfg.id, n.cfg.database);
          return (await d.listConstraints(n.table, n.schema)).map((info): DbNode => ({ kind: "constraint", cfg: n.cfg, info }));
        }
        default:
          return [];
      }
    } catch (e) {
      if (n.kind === "connection") {
        // Drop the cached driver so the next expand retries with fresh settings.
        await this.sessions.disconnect(n.cfg.id, { only: session });
      }
      return [{ kind: "error", cfg: n.cfg, message: describeConnectError(n.cfg, e) }];
    }
  }
}
