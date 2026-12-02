import type { SqliteExecutor } from "../sql";

export interface Migration {
  name: string;
  up: (tx: SqliteExecutor) => Promise<void>;
}

export async function execAll(tx: SqliteExecutor, statements: string[]) {
  for (const statement of statements) await tx.exec(statement);
}

export const META_TABLE = `CREATE TABLE IF NOT EXISTS neo_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`;

export const VFS_TABLES = [
  `CREATE TABLE IF NOT EXISTS vfs_nodes (
    path TEXT PRIMARY KEY,
    parent TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('file', 'directory')),
    size INTEGER NOT NULL,
    mtime INTEGER NOT NULL,
    chunks TEXT NOT NULL,
    blob TEXT
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS vfs_nodes_by_parent ON vfs_nodes (parent, path)`,
  `CREATE TABLE IF NOT EXISTS vfs_chunks (
    hash TEXT PRIMARY KEY,
    data BLOB NOT NULL,
    refs INTEGER NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS vfs_blobs (
    key TEXT PRIMARY KEY,
    size INTEGER NOT NULL,
    hash TEXT NOT NULL,
    refs INTEGER NOT NULL
  ) STRICT`,
];
