import { execAll, META_TABLE, VFS_TABLES, type Migration } from "./shared";

const baseline: Migration = {
  name: "baseline",
  up: (tx) =>
    execAll(tx, [
      META_TABLE,
      `CREATE TABLE IF NOT EXISTS neo_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`,
      `CREATE TABLE IF NOT EXISTS neo_secrets (
        name TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT`,
      `CREATE TABLE IF NOT EXISTS neo_providers (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        base_url TEXT,
        models TEXT NOT NULL DEFAULT '[]',
        env TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      ) STRICT`,
      `CREATE TABLE IF NOT EXISTS neo_agents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        title TEXT,
        description TEXT,
        instructions TEXT,
        is_primary INTEGER NOT NULL DEFAULT 0,
        created_by TEXT,
        idempotency_key TEXT UNIQUE,
        state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'deleting')),
        status TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT`,
      ...VFS_TABLES,
    ]),
};

export const COORDINATOR_MIGRATIONS: Migration[] = [baseline];
