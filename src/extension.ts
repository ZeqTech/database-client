import * as crypto from "crypto";
import * as vscode from "vscode";
import { openConnectionForm } from "./connectionForm";
import { exportConnections, parseConnections, sameTarget } from "./connectionIo";
import { showDiagram } from "./diagram";
import { ConnectionStore, Sessions } from "./connections";
import { GridPanel } from "./grid";
import { ConnectionDecorations, DbNode, DbTreeProvider } from "./tree";
import { toCsv, toInserts, toJson, toTsv } from "./export";
import { destructiveReasons } from "./destructive";
import { ago, QueryHistory } from "./history";
import { SavedQueries } from "./saved";
import { buildStatements, countChanges, parseChanges } from "./stage";
import { buildCreateTable, isIntegerType, NewColumn, TYPE_CHOICES } from "./tableDesign";
import { ColumnInfo, CONNECTION_COLORS, ConnColor, ConnectionConfig, DbType } from "./types";
import { checkForUpdates, reinstall } from "./updater";
import { explainSql, statementAt } from "./util";

/** "zeqs-query" is ours alone, so other SQL extensions' Ctrl+Enter bindings do not fire in editors we open. */
const QUERY_LANGS = new Set(["sql", "zeqs-query"]);
const cfg = () => vscode.workspace.getConfiguration("dbclient");
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** One-time notice: connections saved with the old SSL checkbox never verified the server certificate. */
function warnLegacySsl(ctx: vscode.ExtensionContext, store: ConnectionStore): void {
  const FLAG = "dbclient.legacySslNoticeShown";
  if (ctx.globalState.get<boolean>(FLAG)) return;
  const names = store.list().filter((c) => c.ssl === true).map((c) => c.name);
  if (names.length === 0) return;
  void ctx.globalState.update(FLAG, true);
  void vscode.window.showWarningMessage(
    `${names.length === 1 ? `Connection "${names[0]}" uses` : `${names.length} connections use`} SSL without verifying the server certificate. ` +
      `Edit ${names.length === 1 ? "it" : "them"} and choose "Verify full" (or "Verify CA") to protect against impersonation.`
  );
}

export function activate(ctx: vscode.ExtensionContext): void {
  const store = new ConnectionStore(ctx);
  warnLegacySsl(ctx, store);
  const sessions = new Sessions(store);
  const saved = new SavedQueries(ctx);
  const tree = new DbTreeProvider(store, sessions, saved);
  const history = new QueryHistory(ctx);
  /** SQL editor URI -> connection id. */
  const bound = new Map<string, { id: string; database?: string }>();

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = "dbclient.selectConnection";
  const updateStatus = () => {
    const ed = vscode.window.activeTextEditor;
    if (!ed || !QUERY_LANGS.has(ed.document.languageId)) return status.hide();
    const b = bound.get(ed.document.uri.toString());
    const c = b ? store.get(b.id) : undefined;
    status.text = `$(database) ${c ? c.name + (b?.database && b.database !== c.database ? ` / ${b.database}` : "") : "No connection"}`;
    status.tooltip = "Select database connection for this SQL editor";
    status.show();
  };

  const pickConnection = async (): Promise<ConnectionConfig | undefined> => {
    const all = store.list();
    if (all.length === 0) {
      const a = await vscode.window.showInformationMessage("No connections yet.", "Add Connection");
      if (a) openConnectionForm(store);
      return undefined;
    }
    const pick = await vscode.window.showQuickPick(
      all.map((c) => ({ label: c.name, description: c.type, c })),
      { placeHolder: "Select a connection" }
    );
    return pick?.c;
  };

  const connFrom = async (n?: DbNode) => (n && n.kind !== "group" ? n.cfg : pickConnection());

  /** The connections a tree command applies to: the multi-selection if any, else the clicked node. */
  const connectionsOf = (n?: DbNode, all?: DbNode[]): ConnectionConfig[] => {
    const nodes = all?.length ? all : n ? [n] : [];
    return nodes.flatMap((x) => (x.kind === "connection" ? [x.cfg] : []));
  };

  const openEditor = async (c: ConnectionConfig, content: string) => {
    const doc = await vscode.workspace.openTextDocument({ language: "zeqs-query", content });
    bound.set(doc.uri.toString(), { id: c.id, database: c.database });
    await vscode.window.showTextDocument(doc);
    updateStatus();
  };

  /** Comment naming the target plus a harmless statement that shows what the connection points at. */
  const starterSql = (c: ConnectionConfig, n?: DbNode): string => {
    const where =
      c.type === "sqlite" ? c.file : `${c.host || "localhost"}${c.port ? `:${c.port}` : ""}${c.database ? ` / ${c.database}` : ""}`;
    const label = { postgres: "PostgreSQL", mysql: "MySQL", sqlite: "SQLite" }[c.type];
    const head = `-- ${c.name} (${label}: ${where})\n`;
    if (n?.kind === "schema") {
      const lit = `'${n.schema.replace(/'/g, "''")}'`;
      return `${head}-- Schema: ${n.schema}\nSELECT table_name, table_type FROM information_schema.tables WHERE table_schema = ${lit} ORDER BY 1;\n`;
    }
    const probe = {
      postgres: "SELECT current_database(), current_user, version();",
      mysql: "SELECT DATABASE() AS db, CURRENT_USER() AS user, VERSION() AS version;",
      sqlite: "SELECT name, type FROM sqlite_master ORDER BY name;",
    }[c.type];
    return `${head}${probe}\n`;
  };

  /** Handles the grid's Copy buttons: tab-separated text, a single cell, or INSERT statements. */
  const copyFromGrid = async (m: { type: string; format?: string; text?: string; columns?: string[]; rows?: unknown[][] }, c: ConnectionConfig, table: string | undefined) => {
    if (m.type !== "copy") return;
    const cols = m.columns ?? [];
    const rows = m.rows ?? [];
    let text = m.text ?? "";
    if (m.format === "tsv") text = toTsv(cols, rows);
    else if (m.format === "insert") {
      const d = await sessions.get(c.id, c.database);
      text = toInserts(c.type, table ?? d.quote("table_name"), (x) => d.quote(x), cols, rows);
    }
    await vscode.env.clipboard.writeText(text);
    vscode.window.setStatusBarMessage(
      m.format === "text" ? "Copied cell" : `Copied ${rows.length} row${rows.length === 1 ? "" : "s"}`,
      2500
    );
  };

  /** Asks before SQL typed by the user drops data or changes every row (see `dbclient.confirmDestructive`). */
  const confirmRun = async (c: ConnectionConfig, sql: string): Promise<boolean> => {
    if (!cfg().get<boolean>("confirmDestructive", true)) return true;
    const reasons = destructiveReasons(sql);
    if (!reasons.length) return true;
    const pick = await vscode.window.showWarningMessage(
      `Run this on "${c.name}"?`,
      { modal: true, detail: `${reasons.join("\n")}\n\n${sql.trim().slice(0, 400)}` },
      "Run"
    );
    return pick === "Run";
  };

  /** Modal yes/no for an action that destroys data. */
  const confirmDanger = async (message: string, detail: string, action: string) =>
    (await vscode.window.showWarningMessage(message, { modal: true, detail }, action)) === action;

  /** Runs statements in one transaction on the node's database; read-only connections refuse. */
  const runChanges = async (c: ConnectionConfig, statements: string[]) =>
    (await sessions.get(c.id, c.database)).runBatch(statements);

  /** Step-by-step prompts that design a table, show the SQL, then create it. Escape at any prompt cancels. */
  const createTableFlow = async (n: Extract<DbNode, { kind: "schema" }>) => {
    const c = n.cfg;
    const d = await sessions.get(c.id, c.database);
    const title = `New table in ${n.schema}`;
    const table = (
      await vscode.window.showInputBox({
        title,
        prompt: "Table name",
        validateInput: (v) => (v.trim() ? undefined : "Enter a name"),
      })
    )?.trim();
    if (!table) return;

    const cols: NewColumn[] = [];
    for (;;) {
      const first = cols.length === 0;
      const name = await vscode.window.showInputBox({
        title: `${title}.${table}: column ${cols.length + 1}`,
        prompt: first ? "Column name" : "Column name (leave empty and press Enter when you are done)",
        validateInput: (v) => (cols.some((x) => x.name === v.trim()) ? "A column with that name exists" : undefined),
      });
      if (name === undefined) return;
      if (!name.trim()) {
        if (first) continue;
        break;
      }
      const CUSTOM = "Other type…";
      const pickedType = await vscode.window.showQuickPick([...TYPE_CHOICES[c.type], CUSTOM], {
        title: `Type of ${name.trim()}`,
      });
      if (!pickedType) return;
      const type =
        pickedType === CUSTOM
          ? (await vscode.window.showInputBox({ title: `Type of ${name.trim()}`, prompt: "SQL type", validateInput: (v) => (v.trim() ? undefined : "Enter a type") }))?.trim()
          : pickedType;
      if (!type) return;

      const options = [
        { label: "Primary key", id: "pk" },
        { label: "Not null", id: "nn" },
        { label: "Unique", id: "uq" },
        ...(isIntegerType(type) ? [{ label: "Auto-increment", id: "ai" }] : []),
      ];
      const flags = await vscode.window.showQuickPick(options, {
        title: `Options for ${name.trim()}`,
        placeHolder: "Select any that apply, then press Enter",
        canPickMany: true,
      });
      if (!flags) return;
      const has = (id: string) => flags.some((f) => f.id === id);
      let def: string | undefined;
      if (!has("ai")) {
        def = await vscode.window.showInputBox({
          title: `Default for ${name.trim()}`,
          prompt: "Default value as a SQL expression, such as 0, 'text' or now() (optional)",
        });
        if (def === undefined) return;
      }
      cols.push({
        name: name.trim(),
        type,
        primaryKey: has("pk"),
        notNull: has("nn"),
        unique: has("uq"),
        autoIncrement: has("ai"),
        default: def?.trim() || undefined,
      });
    }

    const sql = buildCreateTable(c.type, (x) => d.quote(x), n.schema, table, cols);
    const CREATE = "$(check) Create table";
    const OPEN = "$(go-to-file) Open the SQL in an editor";
    const pick = await vscode.window.showQuickPick(
      [
        { label: CREATE, detail: sql.replace(/\s+/g, " ") },
        { label: OPEN, detail: "Review or change it, then run it yourself" },
      ],
      { title: `Create ${n.schema}.${table}?`, placeHolder: "Choose what to do with the table definition" }
    );
    if (!pick) return;
    if (pick.label === OPEN) return openEditor(c, `${sql}\n`);
    await runChanges(c, [sql]);
    vscode.window.showInformationMessage(`Created table ${n.schema}.${table}.`);
    tree.refresh();
  };

  /** Quoted `schema.table` names of every table in a database node. */
  const tablesOf = async (n: Extract<DbNode, { kind: "database" }>): Promise<string[]> => {
    const d = await sessions.get(n.cfg.id, n.database);
    const out: string[] = [];
    for (const s of await d.listSchemas()) {
      for (const o of await d.listObjects(s)) if (o.kind === "table") out.push(`${d.quote(s)}.${d.quote(o.name)}`);
    }
    return out;
  };

  const qualified = async (n: Extract<DbNode, { kind: "object" }>) => {
    const d = await sessions.get(n.cfg.id, n.cfg.database);
    return n.schema ? `${d.quote(n.schema)}.${d.quote(n.obj.name)}` : d.quote(n.obj.name);
  };

  /** DDL for the node's scope: one table/view, one schema, or the whole connection. */
  const loadDdl = (c: ConnectionConfig, n?: DbNode) =>
    vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: "Loading DDL…" }, async () => {
      const d = await sessions.get(c.id, c.database);
      let schema: string | undefined;
      let table: string | undefined;
      if (n?.kind === "schema") schema = n.schema;
      else if (n?.kind === "object") [schema, table] = [n.schema, n.obj.name];
      else if (n?.kind === "column") [schema, table] = [n.schema, n.table];
      const label = [c.name, schema, table].filter(Boolean).join("_");
      const header = `-- DDL for ${[c.name, schema, table].filter(Boolean).join(" / ")} (${c.type})\n-- Generated ${new Date().toISOString()}\n\n`;
      if (table || !d.hasSchemas || schema) return { label, ddl: header + (await d.getDdl(schema, table)) + "\n" };
      const parts: string[] = [];
      for (const s of await d.listSchemas()) parts.push(`-- Schema: ${s}\n${await d.getDdl(s)}`);
      return { label, ddl: header + parts.join("\n\n") + "\n" };
    });

  /** Run indicator next to the connection item: spinner while running, then result summary or error. */
  const runStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 49);
  let runTimer: NodeJS.Timeout | undefined;
  /** Connections with a statement running from an SQL editor; the status bar item cancels them. */
  const running = new Set<ConnectionConfig>();
  const setRunning = (c: ConnectionConfig, on: boolean) => {
    if (on) running.add(c);
    else running.delete(c);
    void vscode.commands.executeCommand("setContext", "dbclient.queryRunning", running.size > 0);
  };
  const setRun = (text: string, o: { tooltip?: string; error?: boolean; clearAfterMs?: number } = {}) => {
    clearTimeout(runTimer);
    runStatus.text = text;
    runStatus.command = running.size ? "dbclient.cancelQuery" : undefined;
    runStatus.tooltip = running.size ? `${o.tooltip ?? ""}\n\nClick to cancel`.trim() : o.tooltip;
    runStatus.backgroundColor = o.error ? new vscode.ThemeColor("statusBarItem.errorBackground") : undefined;
    runStatus.show();
    if (o.clearAfterMs) runTimer = setTimeout(() => runStatus.hide(), o.clearAfterMs);
  };
  ctx.subscriptions.push(runStatus, { dispose: () => clearTimeout(runTimer) });

  const rowsText = (n: number, truncated?: boolean) =>
    `${n.toLocaleString()} row${n === 1 ? "" : "s"}${truncated ? " (truncated)" : ""}`;

  const runSql = async (c: ConnectionConfig, sql: string) => {
    const key = `results:${c.id}`;
    // Only result sets get a panel; an already-open one is kept up to date.
    const panel = (create: boolean) =>
      create || GridPanel.has(key) ? GridPanel.show(key, `Results — ${c.name}`, (m) => void copyFromGrid(m, c, undefined)) : undefined;
    if (!(await confirmRun(c, sql))) return;
    setRunning(c, true);
    setRun(`$(sync~spin) Running on ${c.name}… (click to cancel)`, { tooltip: sql.trim().slice(0, 300) });
    try {
      const d = await sessions.get(c.id, c.database);
      const r = await d.query(sql, cfg().get<number>("maxRows", 10000));
      setRunning(c, false);
      const hasRows = r.columns.length > 0;
      const summary = hasRows ? rowsText(r.rows.length, r.truncated) : `${r.affected ?? 0} row(s) affected`;
      panel(hasRows)?.post({
        type: "data",
        columns: r.columns,
        rows: r.rows,
        info: hasRows ? `${summary} · ${r.elapsedMs} ms` : `Statement OK · ${summary} · ${r.elapsedMs} ms`,
      });
      setRun(`$(check) ${c.name}: ${summary} · ${r.elapsedMs} ms`, {
        tooltip: `Query succeeded on ${c.name}`,
        clearAfterMs: 10000,
      });
      void history.add(c.id, sql, true);
      if (/^\s*(create|drop|alter|rename)\b/i.test(sql)) tree.refresh();
    } catch (e) {
      const msg = errText(e);
      setRunning(c, false);
      void history.add(c.id, sql, false);
      panel(false)?.post({ type: "data", error: msg });
      setRun(`$(error) ${c.name}: query failed`, { tooltip: msg, error: true });
      vscode.window.showErrorMessage(`${c.name}: ${msg}`);
    }
  };

  const run = async (all: boolean, explain = false) => {
    const ed = vscode.window.activeTextEditor;
    if (!ed) return;
    const key = ed.document.uri.toString();
    const b = bound.get(key);
    let c = b ? store.get(b.id) : undefined;
    if (c && b?.database) c = { ...c, database: b.database };
    if (!c) {
      c = await pickConnection();
      if (!c) return;
      bound.set(key, { id: c.id, database: c.database });
      updateStatus();
    }
    let sql: string;
    if (!ed.selection.isEmpty) sql = ed.document.getText(ed.selection);
    else if (all) sql = ed.document.getText();
    else sql = statementAt(ed.document.getText(), ed.document.offsetAt(ed.selection.active));
    if (!sql.trim()) {
      vscode.window.showWarningMessage("Nothing to run.");
      return;
    }
    await runSql(c, explain ? explainSql(c.type, sql) : sql);
  };

  const openTable = async (n: Extract<DbNode, { kind: "object" }>, restore?: { state: unknown; page: number }) => {
    const size = cfg().get<number>("pageSize", 100);
    const d = await sessions.get(n.cfg.id, n.cfg.database);
    const qn = await qualified(n);
    let page = restore?.page ?? 0;
    let restoreState = restore?.state;
    /** Text typed in the table view's WHERE and ORDER BY boxes. */
    let where = "";
    let orderBy = "";
    const baseSql = () => `SELECT * FROM ${qn}${where ? ` WHERE ${where}` : ""}${orderBy ? ` ORDER BY ${orderBy}` : ""}`;
    /** Latest staged edits reported by the table view; kept here so closing the tab can offer to commit them. */
    let staged: { count: number; changes?: unknown; state?: unknown } = { count: 0 };
    let tableCols: ColumnInfo[] = [];
    if (n.obj.kind === "table") tableCols = await d.listColumns(n.obj.name, n.schema).catch(() => []);
    const pkNames = tableCols.filter((c) => c.primaryKey).map((c) => c.name);
    let total: number | undefined;
    let custom = false;
    const label = n.schema ? `${n.schema}.${n.obj.name}` : n.obj.name;

    const load = async () => {
      try {
        const r = await d.query(`${baseSql()} LIMIT ${size + 1} OFFSET ${page * size}`, size + 1);
        const hasNext = r.rows.length > size;
        const rows = r.rows.slice(0, size);
        const from = rows.length ? page * size + 1 : 0;
        const range = `Rows ${from.toLocaleString()}–${(page * size + rows.length).toLocaleString()}`;
        grid.post({
          type: "data",
          columns: r.columns,
          rows,
          info: `${label}${where ? " (filtered)" : ""} · ${range}${total !== undefined ? ` of ${total.toLocaleString()}` : ""} · ${r.elapsedMs} ms`,
          where,
          orderBy,
          paging: { page, hasPrev: page > 0, hasNext },
          editor: true,
          edit:
            n.obj.kind === "table"
              ? {
                  pk: pkNames.map((p) => r.columns.indexOf(p)),
                  keyed: pkNames.length > 0 && pkNames.every((p) => r.columns.includes(p)),
                  readOnly: !!store.get(n.cfg.id)?.readOnly,
                }
              : undefined,
          restore: restoreState,
        });
        restoreState = undefined;
        staged = { count: 0 };
      } catch (e) {
        grid.post({ type: "data", error: errText(e) });
      }
    };
    const countRows = () =>
      d
        .query(`SELECT COUNT(*) FROM ${qn}${where ? ` WHERE ${where}` : ""}`, 1)
        .then((r) => {
          total = Number(r.rows[0]?.[0]);
          return load();
        })
        .catch(() => {});

    /** Runs the SQL typed in the table view's input (selection, else statement at cursor). */
    const runCustom = async (m: { sql?: string; start?: number; end?: number }) => {
      const text = m.sql ?? "";
      const [a, b] = [Math.min(m.start ?? 0, m.end ?? 0), Math.max(m.start ?? 0, m.end ?? 0)];
      const sql = a !== b ? text.slice(a, b) : statementAt(text, a);
      if (!sql.trim()) {
        grid.post({ type: "data", error: "Nothing to run.", editor: true });
        return;
      }
      if (!(await confirmRun(n.cfg, sql))) return;
      custom = true;
      try {
        const r = await d.query(sql, cfg().get<number>("maxRows", 10000));
        const info = r.columns.length
          ? `Query · ${r.rows.length.toLocaleString()} row${r.rows.length === 1 ? "" : "s"}${r.truncated ? " (truncated)" : ""} · ${r.elapsedMs} ms`
          : `Statement OK · ${r.affected ?? 0} row(s) affected · ${r.elapsedMs} ms`;
        void history.add(n.cfg.id, sql, true);
        grid.post({ type: "data", columns: r.columns, rows: r.rows, info, paging: null, editor: true });
        if (/^\s*(create|drop|alter|rename)\b/i.test(sql)) tree.refresh();
      } catch (e) {
        grid.post({ type: "data", error: errText(e), editor: true });
      }
    };

    /** Applies staged changes in one transaction. */
    const commit = async (raw: unknown) => {
      const changes = parseChanges(raw, tableCols.map((c) => c.name));
      const statements = buildStatements(n.cfg.type, qn, (x) => d.quote(x), changes);
      if (!statements.length) return 0;
      await d.runBatch(statements);
      return countChanges(changes);
    };

    const grid = GridPanel.show(
      `table:${n.cfg.id}:${n.cfg.database ?? ""}:${label}`,
      label,
      async (m) => {
        if (m.type === "copy") return void copyFromGrid(m, n.cfg, qn);
        if (m.type === "staged") {
          staged = { count: m.count ?? 0, changes: m.changes, state: m.state };
          return;
        }
        if (m.type === "commit") {
          try {
            await commit(m.changes);
            staged = { count: 0 };
            custom = false;
            await load();
            void countRows();
          } catch (e) {
            grid.post2({ type: "commitError", error: errText(e) });
          }
          return;
        }
        // Leaving the current view (page, reload, custom SQL) with staged edits needs a yes.
        if (staged.count && ["page", "refresh", "reset", "run", "query"].includes(m.type)) {
          const ok = await vscode.window.showWarningMessage(
            `Discard ${staged.count} staged change${staged.count === 1 ? "" : "s"} in ${label}?`,
            { modal: true },
            "Discard"
          );
          if (!ok) return;
          staged = { count: 0 };
        }
        if (m.type === "query") {
          where = (m.where ?? "").trim();
          orderBy = (m.orderBy ?? "").trim();
          page = 0;
          total = undefined;
          custom = false;
          await load();
          void countRows();
          return;
        }
        if (m.type === "page" && !custom) {
          page = Math.max(0, page + (m.dir ?? 0));
          load();
        } else if (m.type === "refresh" || m.type === "reset") {
          custom = false;
          load().then(countRows);
        } else if (m.type === "run") {
          runCustom(m);
        }
      },
      vscode.ViewColumn.Active
    );
    grid.onClose(async () => {
      const s = staged;
      if (!s.count) return;
      staged = { count: 0 };
      const pick = await vscode.window.showWarningMessage(
        `${label} has ${s.count} uncommitted change${s.count === 1 ? "" : "s"}. Closing it discards them.`,
        { modal: true },
        "Commit",
        "Keep Editing"
      );
      if (pick === "Commit") {
        try {
          await commit(s.changes);
          vscode.window.showInformationMessage(`Committed ${s.count} change${s.count === 1 ? "" : "s"} to ${label}.`);
          return;
        } catch (e) {
          vscode.window.showErrorMessage(`Commit failed: ${errText(e)}`);
        }
      }
      if (pick) void openTable(n, { state: s.state, page });
    });
    grid.post({ type: "data", editor: true, initSql: `SELECT * FROM ${qn} LIMIT 100;`, info: "Loading…" });
    await load();
    countRows();
  };

  const treeView = vscode.window.createTreeView("dbclient.connections", {
    treeDataProvider: tree,
    dragAndDropController: tree,
    canSelectMany: true,
    showCollapseAll: true,
  });
  const applyFilter = (text: string) => {
    tree.setFilter(text);
    treeView.description = tree.filter ? `Filter: ${tree.filter}` : undefined;
    void vscode.commands.executeCommand("setContext", "dbclient.filterActive", !!tree.filter);
  };

  ctx.subscriptions.push(
    status,
    vscode.window.registerFileDecorationProvider(new ConnectionDecorations(sessions)),
    treeView,
    vscode.window.onDidChangeActiveTextEditor(updateStatus),
    vscode.workspace.onDidCloseTextDocument((d) => bound.delete(d.uri.toString())),
    { dispose: () => void sessions.disposeAll() },

    vscode.commands.registerCommand("dbclient.setGroup", async (n?: DbNode, all?: DbNode[]) => {
      const targets = connectionsOf(n, all);
      if (!targets.length) return;
      const groups = [...new Set(store.list().flatMap((c) => (c.group ? [c.group] : [])))].sort();
      const NEW = "$(add) New group…";
      const NONE = "$(close) No group";
      const pick = await vscode.window.showQuickPick([NEW, ...groups, NONE], { placeHolder: "Move to group" });
      if (!pick) return;
      let group: string | undefined;
      if (pick === NEW) {
        const name = (await vscode.window.showInputBox({ prompt: "Group name" }))?.trim();
        if (!name) return;
        group = name;
      } else if (pick !== NONE) group = pick;
      await store.saveMany(targets.map((c) => ({ ...c, group })));
    }),
    vscode.commands.registerCommand("dbclient.setColor", async (n?: DbNode, all?: DbNode[]) => {
      const targets = connectionsOf(n, all);
      if (!targets.length) return;
      const items = [
        { label: "None", id: undefined as ConnColor | undefined, iconPath: new vscode.ThemeIcon("circle-slash") },
        ...(Object.entries(CONNECTION_COLORS) as [ConnColor, (typeof CONNECTION_COLORS)[ConnColor]][]).map(([id, v]) => ({
          label: v.label,
          id,
          iconPath: new vscode.ThemeIcon("circle-filled", new vscode.ThemeColor(v.themeColor)),
        })),
      ];
      const pick = await vscode.window.showQuickPick(items, { placeHolder: "Connection color" });
      if (pick) await store.saveMany(targets.map((c) => ({ ...c, color: pick.id })));
    }),
    vscode.commands.registerCommand("dbclient.renameGroup", async (n?: DbNode) => {
      if (n?.kind !== "group") return;
      const name = (await vscode.window.showInputBox({ prompt: "Rename group", value: n.name }))?.trim();
      if (!name || name === n.name) return;
      await store.saveMany(store.list().filter((c) => c.group === n.name).map((c) => ({ ...c, group: name })));
    }),
    vscode.commands.registerCommand("dbclient.removeGroup", async (n?: DbNode) => {
      if (n?.kind !== "group") return;
      const ok = await vscode.window.showWarningMessage(
        `Remove group "${n.name}"? Its connections are kept and become ungrouped.`,
        { modal: true },
        "Remove Group"
      );
      if (ok) await store.saveMany(store.list().filter((c) => c.group === n.name).map((c) => ({ ...c, group: undefined })));
    }),
    vscode.commands.registerCommand("dbclient.addConnection", () => openConnectionForm(store)),
    vscode.commands.registerCommand("dbclient.exportConnections", async () => {
      const list = store.list();
      if (!list.length) return void vscode.window.showInformationMessage("There are no connections to export.");
      const uri = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file("database-connections.json"),
        filters: { JSON: ["json"] },
        title: "Export connections",
      });
      if (!uri) return;
      await vscode.workspace.fs.writeFile(uri, Buffer.from(exportConnections(list), "utf8"));
      vscode.window.showInformationMessage(`Exported ${list.length} connection${list.length === 1 ? "" : "s"}. Passwords are not included.`);
    }),
    vscode.commands.registerCommand("dbclient.importConnections", async () => {
      const picked = await vscode.window.showOpenDialog({ canSelectMany: false, filters: { JSON: ["json"] }, title: "Import connections" });
      if (!picked?.[0]) return;
      try {
        const bytes = await vscode.workspace.fs.readFile(picked[0]);
        if (bytes.length > 5_000_000) throw new Error("The file is too large to be a connection export");
        const incoming = parseConnections(Buffer.from(bytes).toString("utf8"));
        const existing = store.list();
        const fresh = incoming.filter((c) => !existing.some((e) => sameTarget(e, c)));
        for (const c of fresh) await store.save(c, "", "");
        const skipped = incoming.length - fresh.length;
        vscode.window.showInformationMessage(
          `Imported ${fresh.length} connection${fresh.length === 1 ? "" : "s"}${skipped ? ` (${skipped} already existed)` : ""}. Enter the passwords by editing each connection.`
        );
      } catch (e) {
        vscode.window.showErrorMessage(`Import failed: ${errText(e)}`);
      }
    }),
    vscode.commands.registerCommand("dbclient.editConnection", async (n?: DbNode) => {
      const c = await connFrom(n);
      if (c) openConnectionForm(store, c);
    }),
    vscode.commands.registerCommand("dbclient.duplicateConnection", async (n?: DbNode) => {
      const c = await connFrom(n);
      if (!c) return;
      const copy = { ...c, id: crypto.randomUUID(), name: `${c.name} (copy)` };
      await store.save(copy, await store.getPassword(c.id), await store.getSslPassphrase(c.id));
    }),
    vscode.commands.registerCommand("dbclient.deleteConnection", async (n?: DbNode) => {
      const c = await connFrom(n);
      if (!c) return;
      const ok = await vscode.window.showWarningMessage(`Delete connection "${c.name}"?`, { modal: true }, "Delete");
      if (ok) {
        await sessions.disconnect(c.id);
        await history.clear(c.id);
        await saved.removeForConnection(c.id);
        await store.remove(c.id);
      }
    }),
    vscode.commands.registerCommand("dbclient.disconnect", async (n?: DbNode) => {
      const c = await connFrom(n);
      if (!c) return;
      await sessions.disconnect(c.id, { collapse: true });
      tree.refresh();
    }),
    vscode.commands.registerCommand("dbclient.refresh", async (n?: DbNode) => {
      if (n?.kind === "connection") await sessions.disconnect(n.cfg.id);
      tree.refresh(n);
    }),
    vscode.commands.registerCommand("dbclient.openTable", async (n?: DbNode) => {
      if (n?.kind !== "object") return;
      try {
        await openTable(n);
      } catch (e) {
        vscode.window.showErrorMessage(errText(e));
      }
    }),
    vscode.commands.registerCommand("dbclient.newQuery", async (n?: DbNode) => {
      const c = await connFrom(n);
      if (!c) return;
      let sql = starterSql(c, n);
      if (n?.kind === "object") sql = `SELECT * FROM ${await qualified(n)} LIMIT 100;\n`;
      await openEditor(c, sql);
    }),
    vscode.commands.registerCommand("dbclient.showDiagram", async (n?: DbNode) => {
      const c = await connFrom(n);
      if (!c) return;
      try {
        const d = await sessions.get(c.id, c.database);
        let schema: string | undefined;
        let focus: string | undefined;
        if (n?.kind === "schema") schema = n.schema;
        else if (n?.kind === "object" || n?.kind === "column") {
          schema = n.schema;
          focus = n.kind === "object" ? n.obj.name : n.table;
        } else if (d.hasSchemas) {
          const schemas = await d.listSchemas();
          schema = schemas.length === 1 ? schemas[0] : await vscode.window.showQuickPick(schemas, { placeHolder: "Select a schema" });
          if (!schema) return;
        }
        const label = schema ? `${c.name} / ${schema}` : c.name;
        await showDiagram(`${c.id}:${c.database ?? ""}:${schema ?? ""}`, label, () => d.getDiagram(schema), focus);
      } catch (e) {
        vscode.window.showErrorMessage(errText(e));
      }
    }),
    vscode.commands.registerCommand("dbclient.viewDdl", async (n?: DbNode) => {
      const c = await connFrom(n);
      if (!c) return;
      try {
        const { ddl } = await loadDdl(c, n);
        await openEditor(c, ddl);
      } catch (e) {
        vscode.window.showErrorMessage(errText(e));
      }
    }),
    vscode.commands.registerCommand("dbclient.generateSql", async (n?: DbNode) => {
      if (n?.kind !== "object") return;
      const pick = await vscode.window.showQuickPick(["SELECT", "INSERT", "UPDATE", "DELETE"], {
        placeHolder: `Generate SQL for ${n.obj.name}`,
      });
      if (!pick) return;
      try {
        const d = await sessions.get(n.cfg.id, n.cfg.database);
        const cols = await d.listColumns(n.obj.name, n.schema);
        const names = cols.map((c) => d.quote(c.name));
        const keys = cols.filter((c) => c.primaryKey).map((c) => d.quote(c.name));
        const where = `WHERE ${(keys.length ? keys : names.slice(0, 1)).map((k) => `${k} = `).join(" AND ")}`;
        const qn = await qualified(n);
        const sql = {
          SELECT: `SELECT ${names.join(", ")}\nFROM ${qn}\nLIMIT 100;\n`,
          INSERT: `INSERT INTO ${qn} (${names.join(", ")})\nVALUES (${names.map(() => "").join(", ")});\n`,
          UPDATE: `UPDATE ${qn}\nSET ${names.map((c) => `${c} = `).join(",\n    ")}\n${where};\n`,
          DELETE: `DELETE FROM ${qn}\n${where};\n`,
        }[pick];
        await openEditor(n.cfg, sql!);
      } catch (e) {
        vscode.window.showErrorMessage(errText(e));
      }
    }),
    vscode.commands.registerCommand("dbclient.copyDdl", async (n?: DbNode) => {
      const c = await connFrom(n);
      if (!c) return;
      try {
        await vscode.env.clipboard.writeText((await loadDdl(c, n)).ddl);
        vscode.window.setStatusBarMessage("DDL copied to clipboard", 3000);
      } catch (e) {
        vscode.window.showErrorMessage(errText(e));
      }
    }),
    vscode.commands.registerCommand("dbclient.exportDdl", async (n?: DbNode) => {
      const c = await connFrom(n);
      if (!c) return;
      try {
        const { ddl, label } = await loadDdl(c, n);
        const uri = await vscode.window.showSaveDialog({
          defaultUri: vscode.Uri.file(`${label.replace(/[^\w.-]+/g, "_")}.sql`),
          filters: { SQL: ["sql"] },
        });
        if (!uri) return;
        await vscode.workspace.fs.writeFile(uri, Buffer.from(ddl, "utf8"));
        vscode.window.showInformationMessage(`DDL exported to ${uri.fsPath}`);
      } catch (e) {
        vscode.window.showErrorMessage(errText(e));
      }
    }),
    vscode.commands.registerCommand("dbclient.runQuery", () => run(false)),
    vscode.commands.registerCommand("dbclient.runAll", () => run(true)),
    vscode.commands.registerCommand("dbclient.exportData", async (n?: DbNode) => {
      if (n?.kind !== "object") return;
      const FORMATS = [
        { label: "CSV", ext: "csv", detail: "Comma-separated values with a header row" },
        { label: "SQL INSERT statements", ext: "sql", detail: "One INSERT per row, to load the data into another database" },
        { label: "JSON", ext: "json", detail: "An array of objects" },
      ];
      const fmt = await vscode.window.showQuickPick(FORMATS, { title: `Export ${n.obj.name}` });
      if (!fmt) return;
      const uri = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file(`${n.obj.name}.${fmt.ext}`),
        filters: { [fmt.label]: [fmt.ext] },
        title: `Export ${n.obj.name}`,
      });
      if (!uri) return;
      try {
        const limit = Math.max(1, cfg().get<number>("exportMaxRows", 100000));
        const { text, count, truncated } = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: `Exporting ${n.obj.name}…` },
          async () => {
            const d = await sessions.get(n.cfg.id, n.cfg.database);
            const qn = await qualified(n);
            const r = await d.query(`SELECT * FROM ${qn}`, limit);
            const text =
              fmt.ext === "csv"
                ? toCsv(r.columns, r.rows)
                : fmt.ext === "json"
                  ? toJson(r.columns, r.rows)
                  : toInserts(n.cfg.type, qn, (x) => d.quote(x), r.columns, r.rows) + "\n";
            return { text, count: r.rows.length, truncated: !!r.truncated };
          }
        );
        await vscode.workspace.fs.writeFile(uri, Buffer.from(text, "utf8"));
        const msg = `Exported ${count.toLocaleString()} row${count === 1 ? "" : "s"} to ${uri.fsPath}`;
        if (truncated) vscode.window.showWarningMessage(`${msg}. Stopped at the limit of ${limit.toLocaleString()} rows (dbclient.exportMaxRows).`);
        else vscode.window.showInformationMessage(msg);
      } catch (e) {
        vscode.window.showErrorMessage(`Export failed: ${errText(e)}`);
      }
    }),
    vscode.commands.registerCommand("dbclient.cancelQuery", async () => {
      if (!running.size) return void vscode.window.showInformationMessage("No query is running.");
      for (const c of [...running]) {
        const d = await sessions.get(c.id, c.database).catch(() => undefined);
        if (!d?.cancelRunning) {
          vscode.window.showWarningMessage(`${c.name}: cancelling is not supported for ${c.type === "sqlite" ? "SQLite" : "this connection"}.`);
          continue;
        }
        await d.cancelRunning().catch((e) => vscode.window.showErrorMessage(`Cancel failed: ${errText(e)}`));
      }
    }),
    vscode.commands.registerCommand("dbclient.explain", () => run(false, true)),
    vscode.commands.registerCommand("dbclient.selectConnection", async () => {
      const ed = vscode.window.activeTextEditor;
      if (!ed) return;
      const c = await pickConnection();
      if (c) {
        bound.set(ed.document.uri.toString(), { id: c.id, database: c.database });
        updateStatus();
      }
    }),
    vscode.commands.registerCommand("dbclient.checkForUpdates", () => checkForUpdates(ctx)),
    vscode.commands.registerCommand("dbclient.reinstall", () => reinstall(ctx)),
    vscode.commands.registerCommand("dbclient.pickHistory", async () => {
      const ed = vscode.window.activeTextEditor;
      const b = ed ? bound.get(ed.document.uri.toString()) : undefined;
      let c = b ? store.get(b.id) : undefined;
      if (!c) c = await pickConnection();
      if (!c) return;
      const entries = history.list(c.id);
      if (!entries.length) return void vscode.window.showInformationMessage(`No history yet for ${c.name}.`);
      const pick = await vscode.window.showQuickPick(
        entries.map((e) => ({
          label: `${e.ok ? "$(check)" : "$(error)"} ${e.sql.split(/\r?\n/)[0].slice(0, 100)}`,
          description: ago(e.at),
          detail: e.sql.includes("\n") || e.sql.length > 100 ? e.sql.replace(/\s+/g, " ").slice(0, 300) : undefined,
          sql: e.sql,
        })),
        { title: `History: ${c.name}`, placeHolder: "Pick a statement to insert", matchOnDetail: true }
      );
      if (!pick) return;
      if (ed && QUERY_LANGS.has(ed.document.languageId)) {
        await ed.edit((eb) => eb.replace(ed.selection, pick.sql));
        if (!bound.has(ed.document.uri.toString())) {
          bound.set(ed.document.uri.toString(), { id: c.id, database: c.database });
          updateStatus();
        }
      } else await openEditor(c, `${pick.sql}\n`);
    }),
    vscode.commands.registerCommand("dbclient.filterConnections", async () => {
      const text = await vscode.window.showInputBox({
        title: "Filter connections",
        prompt: "Show connections whose name, group, host or database contains these words",
        value: tree.filter,
      });
      if (text !== undefined) applyFilter(text);
    }),
    vscode.commands.registerCommand("dbclient.clearFilter", () => applyFilter("")),
    vscode.commands.registerCommand("dbclient.saveQuery", async () => {
      const ed = vscode.window.activeTextEditor;
      if (!ed) return;
      const text = (ed.selection.isEmpty ? ed.document.getText() : ed.document.getText(ed.selection)).trim();
      if (!text) return void vscode.window.showWarningMessage("Nothing to save.");
      const b = bound.get(ed.document.uri.toString());
      const c = (b ? store.get(b.id) : undefined) ?? (await pickConnection());
      if (!c) return;
      const first = text.split(/\r?\n/).find((l) => l.trim() && !l.trim().startsWith("--")) ?? text;
      const name = (
        await vscode.window.showInputBox({ title: `Save query to ${c.name}`, prompt: "Name", value: first.trim().slice(0, 60), validateInput: (v) => (v.trim() ? undefined : "Enter a name") })
      )?.trim();
      if (!name) return;
      await saved.add(c.id, name, text);
      vscode.window.setStatusBarMessage(`Saved "${name}" under ${c.name}`, 3000);
    }),
    vscode.commands.registerCommand("dbclient.openSaved", async (n?: DbNode) => {
      if (n?.kind === "saved") await openEditor(n.cfg, `${n.query.sql}\n`);
    }),
    vscode.commands.registerCommand("dbclient.renameSaved", async (n?: DbNode) => {
      if (n?.kind !== "saved") return;
      const name = (await vscode.window.showInputBox({ title: "Rename saved query", value: n.query.name, validateInput: (v) => (v.trim() ? undefined : "Enter a name") }))?.trim();
      if (name && name !== n.query.name) await saved.rename(n.query.id, name);
    }),
    vscode.commands.registerCommand("dbclient.deleteSaved", async (n?: DbNode) => {
      if (n?.kind !== "saved") return;
      if (await confirmDanger(`Delete saved query "${n.query.name}"?`, "It is removed from this connection.", "Delete")) await saved.remove(n.query.id);
    }),
    vscode.commands.registerCommand("dbclient.clearHistory", async () => {
      const c = await pickConnection();
      if (!c) return;
      const ok = await confirmDanger(`Clear the query history of "${c.name}"?`, "The saved statements for this connection are removed.", "Clear History");
      if (ok) await history.clear(c.id);
    }),
    vscode.commands.registerCommand("dbclient.createTable", async (n?: DbNode) => {
      if (n?.kind !== "schema") return;
      try {
        await createTableFlow(n);
      } catch (e) {
        vscode.window.showErrorMessage(errText(e));
      }
    }),
    vscode.commands.registerCommand("dbclient.createDatabase", async (n?: DbNode) => {
      const c = await connFrom(n);
      if (!c) return;
      if (c.type === "sqlite") return void vscode.window.showInformationMessage("A SQLite connection is a single database file.");
      const name = (
        await vscode.window.showInputBox({
          title: `New database on ${c.name}`,
          prompt: "Database name",
          validateInput: (v) => (v.trim() ? undefined : "Enter a name"),
        })
      )?.trim();
      if (!name) return;
      try {
        const d = await sessions.get(c.id, c.database);
        // Not run in a transaction: servers refuse CREATE DATABASE inside one.
        await d.query(`CREATE DATABASE ${d.quote(name)}`, 1);
        vscode.window.showInformationMessage(`Created database ${name}.`);
        tree.refresh();
      } catch (e) {
        vscode.window.showErrorMessage(errText(e));
      }
    }),
    vscode.commands.registerCommand("dbclient.createSchema", async (n?: DbNode) => {
      if (n?.kind !== "database") return;
      const name = (
        await vscode.window.showInputBox({
          title: `New schema in ${n.database}`,
          prompt: "Schema name",
          validateInput: (v) => (v.trim() ? undefined : "Enter a name"),
        })
      )?.trim();
      if (!name) return;
      try {
        const d = await sessions.get(n.cfg.id, n.database);
        await d.query(`CREATE SCHEMA ${d.quote(name)}`, 1);
        vscode.window.showInformationMessage(`Created schema ${name}.`);
        tree.refresh();
      } catch (e) {
        vscode.window.showErrorMessage(errText(e));
      }
    }),
    vscode.commands.registerCommand("dbclient.dropSchema", async (n?: DbNode) => {
      if (n?.kind !== "schema") return;
      // In MySQL a schema is a database, so this drops the database.
      const mysql = n.cfg.type === "mysql";
      const what = mysql ? "database" : "schema";
      const ok = await confirmDanger(
        `Drop ${what} "${n.schema}"?`,
        `Every table, view and other object in it is deleted with its data. It cannot be undone.`,
        mysql ? "Drop Database" : "Drop Schema"
      );
      if (!ok) return;
      try {
        const d = await sessions.get(n.cfg.id, n.cfg.database);
        await d.query(mysql ? `DROP DATABASE ${d.quote(n.schema)}` : `DROP SCHEMA ${d.quote(n.schema)} CASCADE`, 1);
        vscode.window.showInformationMessage(`Dropped ${what} ${n.schema}.`);
        tree.refresh();
      } catch (e) {
        vscode.window.showErrorMessage(errText(e));
      }
    }),
    vscode.commands.registerCommand("dbclient.clearAllTables", async (n?: DbNode) => {
      if (n?.kind !== "database") return;
      try {
        const tables = await tablesOf(n);
        if (!tables.length) return void vscode.window.showInformationMessage(`${n.database} has no tables.`);
        const ok = await confirmDanger(
          `Remove all rows from ${tables.length} table${tables.length === 1 ? "" : "s"} in "${n.database}"?`,
          "Every table in every schema is emptied, identity counters restart, and tables that reference them are emptied too. It cannot be undone.",
          "Clear All Tables"
        );
        if (!ok) return;
        await runChanges(n.cfg, [`TRUNCATE TABLE ${tables.join(", ")} RESTART IDENTITY CASCADE`]);
        vscode.window.showInformationMessage(`Cleared ${tables.length} table${tables.length === 1 ? "" : "s"} in ${n.database}.`);
      } catch (e) {
        vscode.window.showErrorMessage(errText(e));
      }
    }),
    vscode.commands.registerCommand("dbclient.dropAllTables", async (n?: DbNode) => {
      if (n?.kind !== "database") return;
      try {
        const tables = await tablesOf(n);
        if (!tables.length) return void vscode.window.showInformationMessage(`${n.database} has no tables.`);
        const ok = await confirmDanger(
          `Drop ${tables.length} table${tables.length === 1 ? "" : "s"} in "${n.database}"?`,
          "Every table in every schema is dropped with its data, along with anything that depends on it. It cannot be undone.",
          "Drop All Tables"
        );
        if (!ok) return;
        await runChanges(n.cfg, tables.map((t) => `DROP TABLE IF EXISTS ${t} CASCADE`));
        vscode.window.showInformationMessage(`Dropped ${tables.length} table${tables.length === 1 ? "" : "s"} in ${n.database}.`);
        tree.refresh();
      } catch (e) {
        vscode.window.showErrorMessage(errText(e));
      }
    }),
    vscode.commands.registerCommand("dbclient.dropDatabase", async (n?: DbNode) => {
      if (n?.kind !== "database") return;
      const typed = await vscode.window.showInputBox({
        title: `Delete database "${n.database}"`,
        prompt: `This permanently deletes the database and everything in it, and disconnects anyone using it. Type "${n.database}" to confirm.`,
        validateInput: (v) => (v === n.database ? undefined : `Type ${n.database} exactly`),
      });
      if (typed !== n.database) return;
      // A database cannot be dropped while connected to it, so go through a maintenance database.
      const maintenance = n.database === "postgres" ? "template1" : "postgres";
      try {
        await sessions.closeDatabase(n.cfg.id, n.database);
        const d = await sessions.get(n.cfg.id, maintenance);
        const target = d.quote(n.database);
        try {
          await d.query(`DROP DATABASE ${target} WITH (FORCE)`, 1);
        } catch (e) {
          // WITH (FORCE) needs PostgreSQL 13; older servers get a plain drop.
          if (!/syntax/i.test(errText(e))) throw e;
          await d.query(`DROP DATABASE ${target}`, 1);
        }
        vscode.window.showInformationMessage(`Deleted database ${n.database}.`);
        if (n.database === n.cfg.database) {
          vscode.window.showWarningMessage(`"${n.cfg.name}" is set to connect to ${n.database}. Edit the connection and pick another database.`);
        }
        await sessions.closeDatabase(n.cfg.id, maintenance);
        tree.refresh();
      } catch (e) {
        vscode.window.showErrorMessage(errText(e));
      }
    }),
    vscode.commands.registerCommand("dbclient.dropTable", async (n?: DbNode) => {
      if (n?.kind !== "object") return;
      const what = n.obj.kind === "view" ? "view" : "table";
      const ok = await confirmDanger(
        `Drop ${what} "${n.obj.name}"?`,
        `This permanently deletes the ${what}${what === "table" ? " and all of its data" : ""}. It cannot be undone.`,
        "Drop"
      );
      if (!ok) return;
      try {
        await runChanges(n.cfg, [`DROP ${what.toUpperCase()} ${await qualified(n)}`]);
        vscode.window.showInformationMessage(`Dropped ${what} ${n.obj.name}.`);
        tree.refresh();
      } catch (e) {
        vscode.window.showErrorMessage(errText(e));
      }
    }),
    vscode.commands.registerCommand("dbclient.clearTable", async (n?: DbNode) => {
      if (n?.kind !== "object" || n.obj.kind !== "table") return;
      const ok = await confirmDanger(
        `Remove all rows from "${n.obj.name}"?`,
        "Every row is removed and the table itself is kept. It cannot be undone.",
        "Clear Table"
      );
      if (!ok) return;
      try {
        const qn = await qualified(n);
        await runChanges(n.cfg, [n.cfg.type === "sqlite" ? `DELETE FROM ${qn}` : `TRUNCATE TABLE ${qn}`]);
        vscode.window.showInformationMessage(`Cleared table ${n.obj.name}.`);
      } catch (e) {
        vscode.window.showErrorMessage(errText(e));
      }
    }),
    vscode.commands.registerCommand("dbclient.copyName", async (n?: DbNode) => {
      if (!n) return;
      const name =
        n.kind === "schema" ? n.schema : n.kind === "object" ? n.obj.name : n.kind === "column" ? n.col.name : undefined;
      if (name) await vscode.env.clipboard.writeText(name);
    })
  );
  updateStatus();
  if (cfg().get<boolean>("update.checkOnStartup", false)) void checkForUpdates(ctx, true);
}

export function deactivate(): void {}
