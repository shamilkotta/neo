import type { SqliteExecutor } from "../sql";
import { execAll, META_TABLE, VFS_TABLES, type Migration } from "./shared";

const MEMORY_COLUMNS = `
    id TEXT PRIMARY KEY,
    owner_kind TEXT NOT NULL DEFAULT 'agent',
    kind TEXT NOT NULL CHECK (kind IN ('essential', 'searchable')),
    origin TEXT NOT NULL DEFAULT 'automatic',
    basis TEXT NOT NULL CHECK (basis IN ('person', 'checked', 'inferred')),
    source_message_id INTEGER,
    user_controlled INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 0,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    checked_at INTEGER,
    used_at INTEGER`;

const MEMORY_INDEX_AND_TRIGGERS = [
  `CREATE INDEX IF NOT EXISTS neo_memories_by_agent ON neo_memories (owner_kind, kind, id)`,
  `CREATE TRIGGER IF NOT EXISTS neo_memories_ai AFTER INSERT ON neo_memories BEGIN
    INSERT INTO neo_memories_fts(rowid, text) VALUES (new.rowid, new.text);
  END`,
  `CREATE TRIGGER IF NOT EXISTS neo_memories_ad AFTER DELETE ON neo_memories BEGIN
    INSERT INTO neo_memories_fts(neo_memories_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
  END`,
  `CREATE TRIGGER IF NOT EXISTS neo_memories_au AFTER UPDATE ON neo_memories BEGIN
    INSERT INTO neo_memories_fts(neo_memories_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
    INSERT INTO neo_memories_fts(rowid, text) VALUES (new.rowid, new.text);
  END`,
];

async function hasColumn(tx: SqliteExecutor, table: string, column: string) {
  return (
    (await tx.get(
      `SELECT 1 FROM pragma_table_info(?) WHERE name = ?`,
      table,
      column,
    )) !== undefined
  );
}

async function addMemoryProvenance(tx: SqliteExecutor) {
  if (await hasColumn(tx, "neo_memories", "basis")) return;
  await execAll(tx, [
    `CREATE TABLE neo_memories_next (${MEMORY_COLUMNS})`,
    `INSERT INTO neo_memories_next (rowid, id, owner_kind, kind, origin, basis, user_controlled, revision, text, created_at, updated_at)
      SELECT rowid, id, owner_kind, kind, origin,
        CASE origin WHEN 'manual' THEN 'person' ELSE 'inferred' END,
        user_controlled, revision, text, created_at, updated_at
      FROM neo_memories`,
    `DROP TABLE neo_memories`,
    `ALTER TABLE neo_memories_next RENAME TO neo_memories`,
    ...MEMORY_INDEX_AND_TRIGGERS,
  ]);
}

const baseline: Migration = {
  name: "baseline",
  up: async (tx) => {
    await execAll(tx, [
      META_TABLE,
      `CREATE TABLE IF NOT EXISTS neo_agent (
        id TEXT PRIMARY KEY,
        profile TEXT NOT NULL,
        conversation_id INTEGER,
        paused INTEGER NOT NULL DEFAULT 0
      ) STRICT`,
      `CREATE TABLE IF NOT EXISTS neo_mailbox (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL CHECK (source IN ('user', 'schedule', 'system', 'agent')),
        text TEXT NOT NULL,
        attachments TEXT NOT NULL DEFAULT '[]',
        meta TEXT NOT NULL DEFAULT '{}',
        answer_to TEXT,
        client_id TEXT UNIQUE,
        status TEXT NOT NULL CHECK (status IN ('queued', 'starting', 'running', 'completed', 'failed', 'interrupted', 'cancelled')),
        position REAL NOT NULL,
        turn_id TEXT,
        steered INTEGER NOT NULL DEFAULT 0,
        pi_submission INTEGER,
        error TEXT,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        settled_at INTEGER
      ) STRICT`,
      `CREATE INDEX IF NOT EXISTS neo_mailbox_queue ON neo_mailbox (status, position)`,
      `CREATE INDEX IF NOT EXISTS neo_mailbox_by_turn ON neo_mailbox (turn_id)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS neo_mailbox_answers ON neo_mailbox (answer_to) WHERE answer_to IS NOT NULL AND status != 'cancelled'`,
      `CREATE TABLE IF NOT EXISTS neo_turns (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'interrupted')),
        input TEXT NOT NULL,
        pi_submission INTEGER,
        answer TEXT,
        error TEXT,
        quiet INTEGER NOT NULL DEFAULT 0,
        stop_requested INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER NOT NULL,
        ended_at INTEGER
      ) STRICT`,
      `CREATE INDEX IF NOT EXISTS neo_turns_by_status ON neo_turns (status, started_at)`,
      `CREATE TABLE IF NOT EXISTS neo_sent (
        id TEXT PRIMARY KEY,
        recipients TEXT NOT NULL,
        expects_reply INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT`,
      `CREATE TABLE IF NOT EXISTS neo_replies (
        sent_id TEXT NOT NULL,
        from_id TEXT NOT NULL,
        from_name TEXT NOT NULL,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        at INTEGER NOT NULL,
        PRIMARY KEY (sent_id, from_id)
      ) STRICT`,
      `CREATE TABLE IF NOT EXISTS neo_inbox (
        id TEXT PRIMARY KEY,
        from_id TEXT NOT NULL,
        from_name TEXT NOT NULL,
        expects_reply INTEGER NOT NULL,
        closed INTEGER NOT NULL DEFAULT 0,
        mailbox_id TEXT,
        created_at INTEGER NOT NULL
      ) STRICT`,
      `CREATE TABLE IF NOT EXISTS neo_schedules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        prompt TEXT NOT NULL,
        spec TEXT NOT NULL,
        anchor_at INTEGER NOT NULL,
        timezone TEXT,
        window_start TEXT,
        window_end TEXT,
        when_busy TEXT NOT NULL CHECK (when_busy IN ('queue', 'skip')),
        missed TEXT NOT NULL CHECK (missed IN ('run', 'skip')),
        quiet INTEGER NOT NULL,
        enabled INTEGER NOT NULL,
        system TEXT,
        created_by TEXT NOT NULL CHECK (created_by IN ('agent', 'person', 'system')),
        origin_key TEXT UNIQUE,
        next_at INTEGER,
        last_at INTEGER,
        last_message_id TEXT,
        run_count INTEGER NOT NULL DEFAULT 0,
        failures INTEGER NOT NULL DEFAULT 0,
        max_runs INTEGER,
        ends_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (system)
      ) STRICT`,
      `CREATE INDEX IF NOT EXISTS neo_schedules_due ON neo_schedules (next_at) WHERE next_at IS NOT NULL`,
      `CREATE TABLE IF NOT EXISTS neo_schedule_runs (
        id TEXT PRIMARY KEY,
        schedule_id TEXT NOT NULL,
        due_at INTEGER NOT NULL,
        fired_at INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('sent', 'skipped', 'failed')),
        reason TEXT,
        message_id TEXT,
        UNIQUE (schedule_id, due_at)
      ) STRICT`,
      `CREATE TABLE IF NOT EXISTS neo_memories (${MEMORY_COLUMNS})`,
      `CREATE VIRTUAL TABLE IF NOT EXISTS neo_memories_fts USING fts5(text, content='neo_memories', content_rowid='rowid')`,
      ...MEMORY_INDEX_AND_TRIGGERS,
      `CREATE TABLE IF NOT EXISTS neo_memory_staged (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        request_id TEXT NOT NULL,
        call_id TEXT NOT NULL UNIQUE,
        op TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT`,
      `CREATE INDEX IF NOT EXISTS neo_memory_staged_by_request ON neo_memory_staged (request_id, seq)`,
      `CREATE TABLE IF NOT EXISTS neo_dreams (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
        conversation_id INTEGER NOT NULL,
        submission_id INTEGER,
        from_message_id INTEGER,
        to_message_id INTEGER,
        report TEXT,
        error TEXT,
        applied INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER NOT NULL,
        ended_at INTEGER
      ) STRICT`,
      `CREATE UNIQUE INDEX IF NOT EXISTS neo_dreams_one_running ON neo_dreams (status) WHERE status = 'running'`,
      `CREATE TABLE IF NOT EXISTS neo_history (
        id INTEGER PRIMARY KEY,
        entry_id INTEGER NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
        text TEXT NOT NULL,
        steps TEXT NOT NULL DEFAULT '[]',
        UNIQUE (entry_id)
      ) STRICT`,
      `CREATE VIRTUAL TABLE IF NOT EXISTS neo_history_fts USING fts5(text, content='neo_history', content_rowid='id', tokenize='unicode61')`,
      `CREATE TRIGGER IF NOT EXISTS neo_history_ai AFTER INSERT ON neo_history BEGIN
        INSERT INTO neo_history_fts(rowid, text) VALUES (new.id, new.text);
      END`,
      `CREATE TRIGGER IF NOT EXISTS neo_history_ad AFTER DELETE ON neo_history BEGIN
        INSERT INTO neo_history_fts(neo_history_fts, rowid, text) VALUES ('delete', old.id, old.text);
      END`,
      ...VFS_TABLES,
    ]);
    await addMemoryProvenance(tx);
  },
};

const removeHeartbeat: Migration = {
  name: "remove_heartbeat",
  up: (tx) =>
    execAll(tx, [
      `DELETE FROM neo_schedule_runs WHERE schedule_id IN (SELECT id FROM neo_schedules WHERE system = 'heartbeat')`,
      `DELETE FROM neo_schedules WHERE system = 'heartbeat'`,
    ]),
};

export const AGENT_MIGRATIONS: Migration[] = [baseline, removeHeartbeat];
