import { AGENT_MIGRATIONS } from "./migrations/agent";
import { COORDINATOR_MIGRATIONS } from "./migrations/coordinator";
import type { Migration } from "./migrations/shared";
import type { SqliteDatabase, SqliteExecutor } from "./sql";

export const SCHEMA_VERSION_KEY = "schema_version";
export const AGENT_SCHEMA_VERSION = AGENT_MIGRATIONS.length;
export const COORDINATOR_SCHEMA_VERSION = COORDINATOR_MIGRATIONS.length;

export class SchemaError extends Error {}

export async function schemaVersion(db: SqliteExecutor) {
  if (!(await hasTable(db, "neo_meta"))) return 0;
  return Number((await getMeta(db, SCHEMA_VERSION_KEY)) ?? 0);
}

async function migrate(db: SqliteDatabase, migrations: Migration[]) {
  await db.transaction(async (tx) => {
    const current = await schemaVersion(tx);
    if (current > migrations.length)
      throw new SchemaError(
        `The data is at schema version ${current}, newer than this build (${migrations.length})`,
      );
    for (const [index, migration] of migrations.entries()) {
      const version = index + 1;
      if (version <= current) continue;
      try {
        await migration.up(tx);
      } catch (error) {
        throw new SchemaError(
          `Migration ${version} (${migration.name}) failed: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
      await setMeta(tx, SCHEMA_VERSION_KEY, String(version));
    }
  });
}

export const migrateAgent = (db: SqliteDatabase) =>
  migrate(db, AGENT_MIGRATIONS);
export const migrateCoordinator = (db: SqliteDatabase) =>
  migrate(db, COORDINATOR_MIGRATIONS);

export async function hasTable(db: SqliteExecutor, name: string) {
  return (
    (await db.get(
      `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`,
      name,
    )) !== undefined
  );
}

export async function getMeta(db: SqliteExecutor, key: string) {
  return (
    await db.get<{ value: string }>(
      `SELECT value FROM neo_meta WHERE key = ?`,
      key,
    )
  )?.value;
}

export async function setMeta(db: SqliteExecutor, key: string, value: string) {
  await db.run(
    `INSERT INTO neo_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    key,
    value,
  );
}
