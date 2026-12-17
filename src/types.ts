export type DbType = "postgres" | "mysql" | "sqlite";

export type ConnColor = "red" | "orange" | "yellow" | "green" | "blue" | "purple" | "pink" | "gray";

/** `themeColor` colours tree icons (VS Code only allows theme colour ids there); `hex` is for the webview swatches. */
export const CONNECTION_COLORS: Record<ConnColor, { label: string; themeColor: string; hex: string }> = {
  red: { label: "Red", themeColor: "charts.red", hex: "#f14c4c" },
  orange: { label: "Orange", themeColor: "charts.orange", hex: "#d18616" },
  yellow: { label: "Yellow", themeColor: "charts.yellow", hex: "#cca700" },
  green: { label: "Green", themeColor: "charts.green", hex: "#89d185" },
  blue: { label: "Blue", themeColor: "charts.blue", hex: "#3794ff" },
  purple: { label: "Purple", themeColor: "charts.purple", hex: "#b180d7" },
  pink: { label: "Pink", themeColor: "terminal.ansiBrightMagenta", hex: "#d670d6" },
  gray: { label: "Gray", themeColor: "disabledForeground", hex: "#8a8a8a" },
};

export type SslMode = "disable" | "require" | "verify-ca" | "verify-full";

export interface SslConfig {
  mode: SslMode;
  /** PEM file with the CA certificate(s) that signed the server certificate. */
  caFile?: string;
  /** PEM client certificate and key for mutual TLS. */
  certFile?: string;
  keyFile?: string;
}

export interface ConnectionConfig {
  id: string;
  name: string;
  type: DbType;
  host?: string;
  port?: number;
  user?: string;
  database?: string;
  /** A plain boolean is the pre-0.6 format and means `require` when true. */
  ssl?: boolean | SslConfig;
  /** SQLite database file path. */
  file?: string;
  /** Folder the connection is listed under in the tree. */
  group?: string;
  color?: ConnColor;
  /** Only statements that read are allowed on this connection. */
  readOnly?: boolean;
}

export interface QueryResult {
  columns: string[];
  rows: unknown[][];
  /** Rows changed, for statements that return no result set. */
  affected?: number;
  elapsedMs: number;
  truncated?: boolean;
}

export interface DbObject {
  name: string;
  kind: "table" | "view";
}

export interface ColumnInfo {
  name: string;
  type: string;
  nullable: boolean;
  primaryKey: boolean;
}

export interface DiagramTable {
  name: string;
  kind: "table" | "view";
  columns: ColumnInfo[];
}

/** A foreign key: `table.columns` references `refTable.refColumns`. */
export interface Relation {
  name: string;
  table: string;
  columns: string[];
  refTable: string;
  refColumns: string[];
}

export interface Diagram {
  tables: DiagramTable[];
  relations: Relation[];
}

export interface IndexInfo {
  name: string;
  columns: string[];
  unique: boolean;
  primary: boolean;
  /** Full definition when the server provides one. */
  definition?: string;
}

export interface ConstraintInfo {
  name: string;
  kind: "primary key" | "unique" | "foreign key" | "check" | "other";
  definition: string;
}

export interface TableStats {
  rows?: number;
  /** True when `rows` is the server's estimate rather than an exact count. */
  approx?: boolean;
  bytes?: number;
}

export interface Driver {
  /** True when objects live under schemas/databases (Postgres, MySQL). */
  readonly hasSchemas: boolean;
  quote(identifier: string): string;
  /** Row count and on-disk size of a table, for tooltips. */
  tableStats(table: string, schema?: string): Promise<TableStats>;
  /** Databases on the server that can be browsed (Postgres, where each database needs its own connection). */
  listDatabases?(): Promise<string[]>;
  listSchemas(): Promise<string[]>;
  listObjects(schema?: string): Promise<DbObject[]>;
  listColumns(table: string, schema?: string): Promise<ColumnInfo[]>;
  listIndexes(table: string, schema?: string): Promise<IndexInfo[]>;
  listConstraints(table: string, schema?: string): Promise<ConstraintInfo[]>;
  /** All tables/views of a schema with columns, plus foreign keys between them. */
  getDiagram(schema?: string): Promise<Diagram>;
  /** CREATE statements for one table/view, or for everything in a schema (the whole database for SQLite). */
  getDdl(schema?: string, table?: string): Promise<string>;
  query(sql: string, maxRows: number): Promise<QueryResult>;
  /** Asks the server to stop whatever this driver is running. Absent where that is not possible (SQLite). */
  cancelRunning?(): Promise<void>;
  /** Runs the statements in one transaction (all or nothing); returns the rows affected. */
  runBatch(statements: string[]): Promise<number>;
  close(): Promise<void>;
}
