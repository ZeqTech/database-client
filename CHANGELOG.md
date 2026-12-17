# Changelog

Generated from commit history by `scripts/changelog.js`.

## [1.2.0] - 2026-12-17

### Added
- Creating a database from the connection menu (ea743c8)
- Creating a schema from the database menu and dropping a schema from the schema menu (ef7c7b4)

## [1.1.0] - 2026-12-17

### Added
- Index and constraint nodes under each table (23fa895)
- Exporting table data as CSV, JSON or INSERT statements from the tree (d2e6ebe)
- A query timeout setting and a cancel command for running queries (66a6838)
- A confirmation before running destructive statements, with a setting to turn it off (1df639b)
- Exporting and importing the connection list as JSON without passwords (6b28aa8)
- An explain query plan command for SQL editors (d8b53a9)
- A filter box for the connection tree (d08ad1b)
- WHERE and ORDER BY filtering to the table viewer (2f41b65)
- Row count and size to table tooltips in the tree (2b301cf)
- Saved queries listed under each connection (b6c2c2e)
- Per-connection query history with a pick-from-history command (4212815)
- Copying cells and rows from the result grid as text or INSERT statements (25762ab)
- A guided new table flow to the schema context menu (90e1592)
- Drop all tables, clear all tables and delete database to the Postgres database menu (45ef582)
- Drop table and clear table to the table context menu (493298f)
- Staged row editing to the table view with commit, discard and a leave confirmation (6518bc1)
- A read-only option to connections that blocks statements that write (d0fddb7)
- Databases to the Postgres tree and fixed the port resetting when editing a connection (ac1d17c)
- Close connection logic fix (60ab02b)
- Close connection and connection indicator (9791cbf)
- Images (b1a29d9)
- Images (b08d960)
- License (79407b6)

### Changed
- Updated make (5203d91)
- Publish v1.0.0 (aeea068)
- Replaced the inline row buttons in the grid with a right-click menu for copy, edit and delete (b65eb6a)
- Update (4cdf284)
- Bumped version (2533eb6)
- Bumped minor version (85cb3d4)
- Switched to pnpm (127e61b)

### Fixed
- Make command (d46c270)

## [0.5.1] - 2026-10-25

### Added
- Images (b1a29d9)
- Images (b08d960)
- License (79407b6)

### Changed
- Bumped minor version (85cb3d4)
- Switched to pnpm (127e61b)

## [0.5.0] - 2026-10-24

### Added
- License (79407b6)

### Changed
- Switched to pnpm (127e61b)

## [0.4.0] - 2026-10-12

### Added
- Screenshots and marketplace description to README and package.json (7f303d1)

### Changed
- Show query run state in the status bar instead of popping a results panel (713b42f)
- Open new queries in a dedicated language so Ctrl+Enter runs on their connection (15b6075)
- Scope New Query to the clicked connection or schema (f16ac5f)
- Updated names (4d800b7)

### Fixed
- Vsix lookup after rename to zeqs-database-client (0c2db79)

### Removed
- Test directory (19dfe7c)

## [0.3.0] - 2026-10-12

### Added
- Changelog generator from commit history (5becb91)
- Generate SQL command for tables and views (bdb7d80)
- Copy DDL command (ea26288)
- Export JSON to the results grid (0f519f6)
- View DDL and Export DDL commands (be3f7c1)
- Icon (f6ac140)
