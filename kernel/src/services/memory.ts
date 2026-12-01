import { present } from "../errors";
import { Type, type Static } from "typebox";
import { ulid } from "../ids";
import type { SqliteDatabase, SqliteExecutor } from "../sql";
import {
  MemoryBasis,
  MemoryKind,
  MemoryOrigin,
  MemoryOwnerKind,
  Memory,
  parseJson,
} from "@neo/client";
export type {
  MemoryBasis,
  MemoryKind,
  MemoryOrigin,
  MemoryOwnerKind,
  Memory,
} from "@neo/client";

export const MEMORY_SCHEMA = async (tx: SqliteExecutor) => {
  await tx.exec(`CREATE TABLE neo_memories (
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
    used_at INTEGER
  )`);
  await tx.exec(
    `CREATE INDEX neo_memories_by_agent ON neo_memories (owner_kind, kind, id)`,
  );
  await tx.exec(
    `CREATE VIRTUAL TABLE neo_memories_fts USING fts5(text, content='neo_memories', content_rowid='rowid')`,
  );
  await tx.exec(`CREATE TRIGGER neo_memories_ai AFTER INSERT ON neo_memories BEGIN
    INSERT INTO neo_memories_fts(rowid, text) VALUES (new.rowid, new.text);
  END`);
  await tx.exec(`CREATE TRIGGER neo_memories_ad AFTER DELETE ON neo_memories BEGIN
    INSERT INTO neo_memories_fts(neo_memories_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
  END`);
  await tx.exec(`CREATE TRIGGER neo_memories_au AFTER UPDATE ON neo_memories BEGIN
    INSERT INTO neo_memories_fts(neo_memories_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
    INSERT INTO neo_memories_fts(rowid, text) VALUES (new.rowid, new.text);
  END`);
  await tx.exec(`CREATE TABLE neo_memory_staged (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id TEXT NOT NULL,
    call_id TEXT NOT NULL UNIQUE,
    op TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT`);
  await tx.exec(
    `CREATE INDEX neo_memory_staged_by_request ON neo_memory_staged (request_id, seq)`,
  );
};

export const MEMORY_TEXT_LIMIT = 500;
export const ESSENTIAL_BUDGET_BYTES = 8192;
export const MEMORY_LIMIT = 128;
export const OWNER_LIMITS: Record<Exclude<MemoryOwnerKind, "agent">, number> = {
  channel: 32,
  connection: 32,
};
const LIST_PAGE = 20;

interface MemoryRow {
  id: string;
  owner_kind: MemoryOwnerKind;
  kind: MemoryKind;
  origin: MemoryOrigin;
  basis: MemoryBasis;
  source_message_id: number | null;
  user_controlled: number;
  revision: number;
  text: string;
  created_at: number;
  updated_at: number;
  checked_at: number | null;
  used_at: number | null;
}

const StagedOp = Type.Union([
  Type.Object({
    type: Type.Literal("remember"),
    text: Type.String(),
    memoryId: Type.Optional(Type.String()),
    inclusion: MemoryKind,
    basis: MemoryBasis,
    sourceMessageId: Type.Union([Type.Number(), Type.Null()]),
    newId: Type.String(),
  }),
  Type.Object({ type: Type.Literal("forget"), memoryId: Type.String() }),
  Type.Object({
    type: Type.Literal("confirm"),
    memoryIds: Type.Array(Type.String()),
  }),
  Type.Object({
    type: Type.Literal("selection"),
    changes: Type.Array(
      Type.Object({
        memoryId: Type.String(),
        inclusion: MemoryKind,
        expectedRevision: Type.Number(),
      }),
    ),
  }),
]);
export type StagedOp = Static<typeof StagedOp>;

export class MemoryError extends Error {}

type Essential = Pick<Memory, "id" | "text" | "basis">;

export function serializeEssential(memories: Essential[]) {
  const entries = memories.map(({ id, text, basis }) => ({ id, text, basis }));
  return `<agent_memories count="${entries.length}">\n${JSON.stringify(entries)}\n</agent_memories>`;
}

const bytes = (memories: Essential[]) =>
  new TextEncoder().encode(serializeEssential(memories)).byteLength;

const normalize = (text: string) => text.replace(/\s+/g, " ").trim();

const checkText = (text: string) => {
  if (!text) throw new MemoryError("A memory needs text");
  if (text.length > MEMORY_TEXT_LIMIT)
    throw new MemoryError(
      `A memory is at most ${MEMORY_TEXT_LIMIT} characters`,
    );
  return text;
};

export interface RememberInput {
  text: string;
  basis: MemoryBasis;
  memoryId?: string;
  inclusion?: MemoryKind;
  sourceMessageId?: number;
}

export class Memories {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly now: () => number = Date.now,
  ) {}

  async add(
    text: string,
    kind: MemoryKind = "searchable",
    id: string = ulid(this.now()),
    options: { ownerKind?: MemoryOwnerKind } = {},
  ) {
    const existing = await this.get(id);
    if (existing) return existing;
    const value = checkText(normalize(text));
    const ownerKind = options.ownerKind ?? "agent";
    const count = await this.count(ownerKind);
    const limit =
      ownerKind === "agent" ? MEMORY_LIMIT : OWNER_LIMITS[ownerKind];
    if (count >= limit)
      throw new MemoryError(
        `The memory limit is reached (${count} of ${limit}); forget one first`,
      );
    let inclusion = kind;
    if (inclusion === "essential") {
      const essential = await this.list("essential", ownerKind);
      if (
        bytes([...essential, { id, text: value, basis: "person" }]) >
        ESSENTIAL_BUDGET_BYTES
      )
        inclusion = "searchable";
    }
    const time = this.now();
    await this.db.run(
      `INSERT INTO neo_memories (id, owner_kind, kind, origin, basis, user_controlled, revision, text, created_at, updated_at)
       VALUES (?, ?, ?, 'manual', 'person', ?, 0, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
      id,
      ownerKind,
      inclusion,
      kind === "essential" ? 1 : 0,
      value,
      time,
      time,
    );
    return present(await this.get(id), `memory ${id}`);
  }

  get(id: string, db: SqliteExecutor = this.db) {
    return getMemory(db, id);
  }

  list(
    kind?: MemoryKind,
    ownerKind: MemoryOwnerKind = "agent",
    db: SqliteExecutor = this.db,
  ) {
    return listMemories(db, kind, ownerKind);
  }

  count(ownerKind: MemoryOwnerKind = "agent", db: SqliteExecutor = this.db) {
    return countMemories(db, ownerKind);
  }

  async update(id: string, change: { text?: string; kind?: MemoryKind }) {
    const current = await this.get(id);
    if (!current) return undefined;
    const text =
      change.text !== undefined
        ? checkText(normalize(change.text))
        : current.text;
    if (change.kind === "essential" && current.kind !== "essential") {
      const others = (await this.list("essential", current.ownerKind)).filter(
        (m) => m.id !== id,
      );
      if (bytes([...others, { ...current, text }]) > ESSENTIAL_BUDGET_BYTES)
        throw new MemoryError("The essential memories are over their budget");
    }
    const edited = change.text !== undefined;
    await this.db.run(
      `UPDATE neo_memories SET text = ?, kind = ?, origin = ?, basis = ?, user_controlled = ?, revision = revision + 1, updated_at = ? WHERE id = ?`,
      text,
      change.kind ?? current.kind,
      edited ? "manual" : current.origin,
      edited ? "person" : current.basis,
      change.kind !== undefined ? 1 : current.userControlled ? 1 : 0,
      this.now(),
      id,
    );
    return this.get(id);
  }

  async remove(id: string) {
    const current = await this.get(id);
    if (!current) return false;
    await this.db.run(`DELETE FROM neo_memories WHERE id = ?`, id);
    return true;
  }

  async clear(ownerKind: MemoryOwnerKind = "agent") {
    const n = await this.count(ownerKind);
    await this.db.run(
      `DELETE FROM neo_memories WHERE owner_kind = ?`,
      ownerKind,
    );
    return n;
  }

  async search(query: string, limit = 8, ownerKind: MemoryOwnerKind = "agent") {
    const terms = searchTerms(query);
    if (terms.length === 0) return [];
    const rows = await this.db.all<MemoryRow>(
      `SELECT m.* FROM neo_memories_fts f JOIN neo_memories m ON m.rowid = f.rowid
       WHERE neo_memories_fts MATCH ? AND m.owner_kind = ? ORDER BY f.rank LIMIT ?`,
      terms.join(" OR "),
      ownerKind,
      Math.min(Math.max(1, limit), 25),
    );
    return rows.map(toMemory);
  }

  async used(ids: string[]) {
    if (ids.length === 0) return;
    await this.db.run(
      `UPDATE neo_memories SET used_at = ? WHERE id IN (${ids.map(() => "?").join(", ")})`,
      this.now(),
      ...ids,
    );
  }

  async page(
    after: string | null,
  ): Promise<{ memories: Memory[]; nextCursor: string | null }> {
    const rows = await this.db.all<MemoryRow>(
      `SELECT * FROM neo_memories WHERE owner_kind = 'agent' AND id > ? ORDER BY id LIMIT ?`,
      after ?? "",
      LIST_PAGE + 1,
    );
    const memories = rows.slice(0, LIST_PAGE).map(toMemory);
    return {
      memories,
      nextCursor:
        rows.length > LIST_PAGE ? (memories.at(-1)?.id ?? null) : null,
    };
  }

  async leastChecked(limit: number) {
    const rows = await this.db.all<MemoryRow>(
      `SELECT * FROM neo_memories WHERE owner_kind = 'agent'
       ORDER BY coalesce(checked_at, 0), coalesce(used_at, 0) DESC, id LIMIT ?`,
      limit,
    );
    return rows.map(toMemory);
  }

  private async projected(requestId: string) {
    const all = new Map((await this.list()).map((m) => [m.id, m]));
    for (const op of await this.stagedOps(this.db, requestId)) {
      if (op.type === "remember") {
        const target = op.memoryId ?? op.newId;
        const current: Memory = all.get(target) ?? {
          id: target,
          ownerKind: "agent",
          kind: op.inclusion,
          origin: "automatic",
          basis: op.basis,
          sourceMessageId: op.sourceMessageId,
          userControlled: false,
          revision: 0,
          text: op.text,
          createdAt: 0,
          updatedAt: 0,
          checkedAt: null,
          usedAt: null,
        };
        all.set(target, {
          ...current,
          text: op.text,
          kind: op.inclusion,
          basis: op.basis,
        });
      } else if (op.type === "forget") all.delete(op.memoryId);
      else if (op.type === "selection")
        for (const c of op.changes) {
          const m = all.get(c.memoryId);
          if (m) all.set(m.id, { ...m, kind: c.inclusion });
        }
    }
    return all;
  }

  private async stagedOps(db: SqliteExecutor, requestId: string) {
    const rows = await db.all<{ op: string }>(
      `SELECT op FROM neo_memory_staged WHERE request_id = ? ORDER BY seq`,
      requestId,
    );
    return rows.map((r) => parseJson(StagedOp, r.op));
  }

  private async stage(requestId: string, callId: string, op: StagedOp) {
    await this.db.run(
      `INSERT INTO neo_memory_staged (request_id, call_id, op, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(call_id) DO NOTHING`,
      requestId,
      callId,
      JSON.stringify(op),
      this.now(),
    );
  }

  async stageRemember(requestId: string, callId: string, input: RememberInput) {
    const text = checkText(normalize(input.text));
    const current = input.memoryId ? await this.get(input.memoryId) : undefined;
    if (input.memoryId && (!current || current.ownerKind !== "agent"))
      throw new MemoryError(
        `No memory has the id "${input.memoryId}"; nothing was saved. Ids come only from recall or list_memories. To save a new memory, call remember again without memoryId.`,
      );
    if (
      current?.userControlled &&
      input.inclusion &&
      input.inclusion !== current.kind
    )
      throw new MemoryError(
        "The person chose this memory's inclusion; it cannot be changed.",
      );
    const planned = await this.projected(requestId);
    const duplicate = [...planned.values()].find(
      (m) => m.id !== input.memoryId && m.text === text,
    );
    if (duplicate && !input.memoryId)
      return {
        status: "unchanged",
        memoryId: duplicate.id,
        inclusion: duplicate.kind,
      };
    const intended: MemoryKind =
      input.inclusion ?? current?.kind ?? "searchable";
    let inclusion = intended;
    if (inclusion === "essential") {
      const others = [...planned.values()].filter(
        (m) => m.kind === "essential" && m.id !== input.memoryId,
      );
      if (
        bytes([
          ...others,
          { id: input.memoryId ?? "new", text, basis: input.basis },
        ]) > ESSENTIAL_BUDGET_BYTES
      ) {
        if (current?.kind === "essential")
          throw new MemoryError("The essential memories are over their budget");
        inclusion = "searchable";
      }
    }
    if (!input.memoryId && planned.size >= MEMORY_LIMIT)
      throw new MemoryError(
        `The memory limit is reached (${planned.size} of ${MEMORY_LIMIT}). Forget or merge one first.`,
      );
    await this.stage(requestId, callId, {
      type: "remember",
      text,
      ...(input.memoryId ? { memoryId: input.memoryId } : {}),
      inclusion,
      basis: input.basis,
      sourceMessageId:
        input.sourceMessageId ?? current?.sourceMessageId ?? null,
      newId: ulid(this.now()),
    });
    return {
      status: "staged",
      memoryId: input.memoryId ?? null,
      inclusion,
      ...(inclusion !== intended
        ? {
            note: "The essential memories are full, so it is saved as searchable.",
          }
        : {}),
    };
  }

  async stageForget(
    requestId: string,
    callId: string,
    memoryId: string,
  ): Promise<{ status: string; memoryId: string }> {
    const current = await this.get(memoryId);
    if (!current || current.ownerKind !== "agent")
      throw new MemoryError(
        "This memory does not belong to the current agent.",
      );
    if (current.userControlled)
      throw new MemoryError(
        "The person controls this memory; only they can remove it.",
      );
    await this.stage(requestId, callId, { type: "forget", memoryId });
    return { status: "staged", memoryId };
  }

  async stageConfirm(requestId: string, callId: string, memoryIds: string[]) {
    const missing = [];
    for (const id of memoryIds) if (!(await this.get(id))) missing.push(id);
    if (missing.length)
      throw new MemoryError(`No memories have the ids ${missing.join(", ")}.`);
    await this.stage(requestId, callId, { type: "confirm", memoryIds });
    return { status: "staged", confirmed: memoryIds.length };
  }

  async stageSelection(
    requestId: string,
    callId: string,
    changes: {
      memoryId: string;
      inclusion: MemoryKind;
      expectedRevision: number;
    }[],
  ): Promise<{ status: string }> {
    if (changes.length < 1 || changes.length > 25)
      throw new MemoryError(
        "Provide 1 to 25 memory selections with their current revisions.",
      );
    const planned = await this.projected(requestId);
    const seen = new Set<string>();
    for (const change of changes) {
      const memory = await this.get(change.memoryId);
      if (
        !memory ||
        memory.revision !== change.expectedRevision ||
        seen.has(change.memoryId)
      )
        throw new MemoryError(
          "A memory changed since you read it, or the revision is wrong. Read it again with recall or list_memories.",
        );
      if (memory.userControlled)
        throw new MemoryError("The person controls this memory's inclusion.");
      seen.add(change.memoryId);
      const p = planned.get(memory.id);
      if (p) planned.set(memory.id, { ...p, kind: change.inclusion });
    }
    const essential = [...planned.values()].filter(
      (m) => m.kind === "essential",
    );
    if (bytes(essential) > ESSENTIAL_BUDGET_BYTES)
      throw new MemoryError(
        "These choices go over the essential memory budget.",
      );
    await this.stage(requestId, callId, { type: "selection", changes });
    return { status: "staged" };
  }

  async finish(tx: SqliteExecutor, requestId: string, completed: boolean) {
    const ops = await this.stagedOps(tx, requestId);
    if (ops.length === 0) return 0;
    let applied = 0;
    if (completed) for (const op of ops) applied += await this.apply(tx, op);
    await tx.run(
      `DELETE FROM neo_memory_staged WHERE request_id = ?`,
      requestId,
    );
    return applied;
  }

  private async apply(tx: SqliteExecutor, op: StagedOp) {
    const time = this.now();
    if (op.type === "remember") {
      const checkedAt = op.basis === "checked" ? time : null;
      if (op.memoryId) {
        const current = await getMemory(tx, op.memoryId);
        if (!current) return 0;
        await tx.run(
          `UPDATE neo_memories SET text = ?, kind = ?, basis = ?, source_message_id = ?,
             checked_at = coalesce(?, checked_at), revision = revision + 1, updated_at = ? WHERE id = ?`,
          op.text,
          current.userControlled ? current.kind : op.inclusion,
          op.basis,
          op.sourceMessageId,
          checkedAt,
          time,
          op.memoryId,
        );
        return 1;
      }
      const same = await tx.get(
        `SELECT 1 FROM neo_memories WHERE owner_kind = 'agent' AND text = ?`,
        op.text,
      );
      if (same || (await countMemories(tx, "agent")) >= MEMORY_LIMIT) return 0;
      await tx.run(
        `INSERT INTO neo_memories (id, owner_kind, kind, origin, basis, source_message_id, user_controlled, revision, text, created_at, updated_at, checked_at)
         VALUES (?, 'agent', ?, 'automatic', ?, ?, 0, 0, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
        op.newId,
        op.inclusion,
        op.basis,
        op.sourceMessageId,
        op.text,
        time,
        time,
        checkedAt,
      );
      return 1;
    }
    if (op.type === "forget") {
      const current = await getMemory(tx, op.memoryId);
      if (!current || current.userControlled) return 0;
      await tx.run(`DELETE FROM neo_memories WHERE id = ?`, op.memoryId);
      return 1;
    }
    if (op.type === "confirm") {
      let n = 0;
      for (const id of op.memoryIds)
        if (
          await tx.get(
            `UPDATE neo_memories SET checked_at = ? WHERE id = ? RETURNING id`,
            time,
            id,
          )
        )
          n++;
      return n;
    }
    let n = 0;
    for (const c of op.changes) {
      const current = await getMemory(tx, c.memoryId);
      if (
        !current ||
        current.userControlled ||
        current.revision !== c.expectedRevision
      )
        continue;
      await tx.run(
        `UPDATE neo_memories SET kind = ?, revision = revision + 1, updated_at = ? WHERE id = ?`,
        c.inclusion,
        time,
        c.memoryId,
      );
      n++;
    }
    return n;
  }
}

export function searchTerms(query: string) {
  return query
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 1)
    .map((t) => `"${t}"*`);
}

async function getMemory(db: SqliteExecutor, id: string) {
  const row = await db.get<MemoryRow>(
    `SELECT * FROM neo_memories WHERE id = ?`,
    id,
  );
  return row ? toMemory(row) : undefined;
}

async function listMemories(
  db: SqliteExecutor,
  kind: MemoryKind | undefined,
  ownerKind: MemoryOwnerKind,
) {
  const rows = kind
    ? await db.all<MemoryRow>(
        `SELECT * FROM neo_memories WHERE owner_kind = ? AND kind = ? ORDER BY id`,
        ownerKind,
        kind,
      )
    : await db.all<MemoryRow>(
        `SELECT * FROM neo_memories WHERE owner_kind = ? ORDER BY id`,
        ownerKind,
      );
  return rows.map(toMemory);
}

async function countMemories(db: SqliteExecutor, ownerKind: MemoryOwnerKind) {
  return (
    (
      await db.get<{ n: number }>(
        `SELECT count(*) AS n FROM neo_memories WHERE owner_kind = ?`,
        ownerKind,
      )
    )?.n ?? 0
  );
}

function toMemory(row: MemoryRow): Memory {
  return {
    id: row.id,
    ownerKind: row.owner_kind,
    kind: row.kind,
    origin: row.origin,
    basis: row.basis,
    sourceMessageId: row.source_message_id,
    userControlled: row.user_controlled === 1,
    revision: row.revision,
    text: row.text,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    checkedAt: row.checked_at,
    usedAt: row.used_at,
  };
}
