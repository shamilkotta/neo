import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { SqliteExecutor } from "@earendil-works/chord/sqlite";
import type {
  Conversation,
  Cursor,
  EntryRecord,
} from "@earendil-works/pi-durable";
import {
  type DebugCursor,
  type DebugEvents,
  type DebugOverview,
  parse,
  parseJson,
  type TimelineEvent,
  type TimelineThread,
} from "@neo/client";
import { Type } from "typebox";
import type { NeoAgent } from "../neo";
import { isConversationId, isEntryId } from "../pi-ids";
import { type MemoryRow, toMemory } from "../services/memory";
import { type DreamRow, toDream } from "./dreams";
import {
  INPUT_ENTRY,
  InputEntryData,
  type MessageRow,
  toMessage,
  toTurn,
  type TurnRow,
} from "./mailbox";

const SCAN = 100;
const context = BACKGROUND_CONTEXT;

const RANK = {
  schedule_run: 0,
  message: 1,
  sent: 2,
  reply: 3,
  dream_started: 4,
  turn_started: 5,
  entry: 6,
  memory: 7,
  turn_ended: 8,
  dream_ended: 9,
} satisfies Record<TimelineEvent["kind"], number>;

type Order = Pick<DebugCursor, "at" | "rank" | "key">;
type Resume = DebugCursor["threads"][string];

const threadKey = (thread: TimelineThread) =>
  thread.kind === "main" ? "main" : `dream:${thread.dreamId}`;

function keyOf(event: TimelineEvent) {
  switch (event.kind) {
    case "message":
      return event.message.id;
    case "schedule_run":
      return `${event.scheduleId}:${event.dueAt}`;
    case "turn_started":
    case "turn_ended":
      return event.turn.id;
    case "entry":
      return `${threadKey(event.thread)}:${String(event.entryId).padStart(16, "0")}`;
    case "dream_started":
    case "dream_ended":
      return event.dream.id;
    case "sent":
      return event.id;
    case "reply":
      return `${event.sentId}:${event.from.id}`;
    case "memory":
      return event.memory.id;
    default: {
      const exhaustive: never = event;
      return exhaustive;
    }
  }
}

const orderOf = (event: TimelineEvent): Order => ({
  at: event.at,
  rank: RANK[event.kind],
  key: keyOf(event),
});

const newerFirst = (a: Order, b: Order) =>
  b.at - a.at ||
  b.rank - a.rank ||
  (a.key < b.key ? 1 : a.key > b.key ? -1 : 0);

const olderThan = (cursor: Order | undefined) => (event: TimelineEvent) =>
  !cursor || newerFirst(cursor, orderOf(event)) < 0;

async function newest<R extends object>(
  db: SqliteExecutor,
  select: string,
  at: string,
  bound: number | undefined,
  limit: number,
  filter = "1",
) {
  if (bound === undefined)
    return db.all<R>(
      `${select} WHERE ${filter} ORDER BY ${at} DESC LIMIT ?`,
      limit,
    );
  const [tied, older] = await Promise.all([
    db.all<R>(`${select} WHERE ${filter} AND ${at} = ?`, bound),
    db.all<R>(
      `${select} WHERE ${filter} AND ${at} < ? ORDER BY ${at} DESC LIMIT ?`,
      bound,
      limit,
    ),
  ]);
  return [...tied, ...older];
}

function stampOf(entry: EntryRecord) {
  for (const message of entry.model ?? [])
    if (typeof message.timestamp === "number") return message.timestamp;
  return undefined;
}

function lastIndex(entries: EntryRecord[], test: (e: EntryRecord) => boolean) {
  for (let i = entries.length - 1; i >= 0; i--)
    if (test(entries[i] as EntryRecord)) return i;
  return -1;
}

function resolved(
  seen: EntryRecord[],
  exhausted: boolean,
  thread: TimelineThread,
  floor: number,
  resume: Resume | undefined,
) {
  const main = thread.kind === "main";
  const known = exhausted
    ? seen.length
    : Math.min(
        lastIndex(seen, (e) => stampOf(e) !== undefined),
        main ? lastIndex(seen, (e) => e.kind === INPUT_ENTRY) : Infinity,
      ) + 1;
  const events: TimelineEvent[] = [];
  let at = floor;
  let turnId: string | null = null;
  for (let i = known - 1; i >= 0; i--) {
    const entry = seen[i] as EntryRecord;
    if (entry.kind === INPUT_ENTRY)
      turnId = parse(InputEntryData, entry.data).turnId;
    at = Math.max(at, stampOf(entry) ?? at);
    events.push({
      kind: "entry",
      at: Math.min(at, resume?.at ?? at),
      thread,
      turnId: main ? turnId : null,
      entryId: entry.id,
      entryKind: entry.kind,
      messages: [...(entry.model ?? [])],
      data: entry.data ?? null,
    });
  }
  return events.toReversed();
}

async function threadEvents(
  conversation: Conversation,
  thread: TimelineThread,
  floor: number,
  before: DebugCursor | undefined,
  limit: number,
) {
  const resume = before?.threads[threadKey(thread)];
  const maxEntryId = resume ? resume.id - 1 : undefined;
  if (maxEntryId !== undefined && !isEntryId(maxEntryId)) return [];
  const keep = olderThan(before);
  const seen: EntryRecord[] = [];
  let cursor: Cursor | undefined;
  for (;;) {
    const page = await conversation.entries(
      { order: "descending", ...(maxEntryId ? { maxEntryId } : {}) },
      SCAN,
      cursor,
      context,
    );
    seen.push(...page.items);
    const exhausted = !page.next || page.items.length === 0;
    const events = resolved(seen, exhausted, thread, floor, resume).filter(
      keep,
    );
    if (exhausted || events.length >= limit) return events;
    cursor = page.next;
  }
}

const RunRow = Type.Object({
  schedule_id: Type.String(),
  name: Type.Union([Type.String(), Type.Null()]),
  due_at: Type.Number(),
  status: Type.Union([
    Type.Literal("sent"),
    Type.Literal("skipped"),
    Type.Literal("failed"),
  ]),
  reason: Type.Union([Type.String(), Type.Null()]),
  message_id: Type.Union([Type.String(), Type.Null()]),
  at: Type.Number(),
});
const SentRow = Type.Object({
  id: Type.String(),
  recipients: Type.String(),
  expects_reply: Type.Number(),
  created_at: Type.Number(),
});
const ReplyRow = Type.Object({
  sent_id: Type.String(),
  from_id: Type.String(),
  from_name: Type.String(),
  kind: Type.String(),
  text: Type.String(),
  at: Type.Number(),
});

const RUN_AT = "MIN(r.fired_at, COALESCE(m.created_at, r.fired_at))";
const DREAM_END = "COALESCE(ended_at, started_at)";
const OPEN_END = Number.MAX_SAFE_INTEGER;

async function turnMessages(db: SqliteExecutor, turnIds: string[]) {
  const rows = await db.all<{ id: string; turn_id: string }>(
    `SELECT id, turn_id FROM neo_mailbox
     WHERE turn_id IN (SELECT value FROM json_each(?)) ORDER BY created_at, id`,
    JSON.stringify(turnIds),
  );
  const byTurn = new Map<string, string[]>();
  for (const row of rows)
    byTurn.set(row.turn_id, [...(byTurn.get(row.turn_id) ?? []), row.id]);
  return byTurn;
}

async function recordEvents(
  db: SqliteExecutor,
  bound: number | undefined,
  limit: number,
) {
  const events: TimelineEvent[] = [];

  for (const row of await newest<MessageRow>(
    db,
    "SELECT * FROM neo_mailbox",
    "created_at",
    bound,
    limit,
  )) {
    const message = toMessage(row);
    events.push({ kind: "message", at: message.createdAt, message });
  }

  for (const raw of await newest(
    db,
    `SELECT r.schedule_id, s.name, r.due_at, r.status, r.reason, r.message_id, ${RUN_AT} AS at
     FROM neo_schedule_runs r
     LEFT JOIN neo_schedules s ON s.id = r.schedule_id
     LEFT JOIN neo_mailbox m ON m.id = r.message_id`,
    RUN_AT,
    bound,
    limit,
  )) {
    const run = parse(RunRow, raw);
    events.push({
      kind: "schedule_run",
      at: run.at,
      scheduleId: run.schedule_id,
      scheduleName: run.name,
      dueAt: run.due_at,
      status: run.status,
      reason: run.reason,
      messageId: run.message_id,
    });
  }

  const started = (
    await newest<TurnRow>(
      db,
      "SELECT * FROM neo_turns",
      "started_at",
      bound,
      limit,
    )
  ).map(toTurn);
  const byTurn = await turnMessages(
    db,
    started.map((t) => t.id),
  );
  for (const turn of started)
    events.push({
      kind: "turn_started",
      at: turn.startedAt,
      turn,
      messageIds: byTurn.get(turn.id) ?? [],
    });
  for (const row of await newest<TurnRow>(
    db,
    "SELECT * FROM neo_turns",
    "ended_at",
    bound,
    limit,
    "ended_at IS NOT NULL",
  )) {
    const turn = toTurn(row);
    events.push({ kind: "turn_ended", at: row.ended_at ?? 0, turn });
  }

  for (const row of await newest<DreamRow>(
    db,
    "SELECT * FROM neo_dreams",
    "started_at",
    bound,
    limit,
  )) {
    const dream = toDream(row);
    events.push({ kind: "dream_started", at: dream.startedAt, dream });
  }
  for (const row of await newest<DreamRow>(
    db,
    "SELECT * FROM neo_dreams",
    DREAM_END,
    bound,
    limit,
    "status != 'running'",
  )) {
    const dream = toDream(row);
    if (dream.status !== "running")
      events.push({ kind: "dream_ended", at: dream.endedAt, dream });
  }

  for (const raw of await newest(
    db,
    "SELECT * FROM neo_sent",
    "created_at",
    bound,
    limit,
  )) {
    const sent = parse(SentRow, raw);
    events.push({
      kind: "sent",
      at: sent.created_at,
      id: sent.id,
      recipients: parseJson(Type.Unknown(), sent.recipients),
      expectsReply: sent.expects_reply === 1,
    });
  }
  for (const raw of await newest(
    db,
    "SELECT * FROM neo_replies",
    "at",
    bound,
    limit,
  )) {
    const reply = parse(ReplyRow, raw);
    events.push({
      kind: "reply",
      at: reply.at,
      sentId: reply.sent_id,
      from: { id: reply.from_id, name: reply.from_name },
      replyKind: reply.kind,
      text: reply.text,
    });
  }

  for (const row of await newest<MemoryRow>(
    db,
    "SELECT * FROM neo_memories",
    "created_at",
    bound,
    limit,
    "owner_kind = 'agent'",
  ))
    events.push({
      kind: "memory",
      at: row.created_at,
      change: "created",
      memory: toMemory(row),
    });
  for (const row of await newest<MemoryRow>(
    db,
    "SELECT * FROM neo_memories",
    "updated_at",
    bound,
    limit,
    "owner_kind = 'agent' AND updated_at != created_at",
  ))
    events.push({
      kind: "memory",
      at: row.updated_at,
      change: "updated",
      memory: toMemory(row),
    });

  return events;
}

async function mainFloor(db: SqliteExecutor, now: number) {
  const row = await db.get<{ at: number | null }>(
    `SELECT MIN(at) AS at FROM (
       SELECT MIN(created_at) AS at FROM neo_mailbox
       UNION ALL SELECT MIN(started_at) FROM neo_turns)`,
  );
  return Math.min(row?.at ?? now, now);
}

export async function debugEvents(
  neo: NeoAgent,
  { before, limit }: { before?: DebugCursor | undefined; limit: number },
): Promise<DebugEvents> {
  const live = neo.services();
  const { db } = neo.host;
  const bound = before?.at;
  const keep = olderThan(before);

  const candidates = [
    ...(await recordEvents(db, bound, limit)),
    ...(await threadEvents(
      await neo.conversation(),
      { kind: "main" },
      await mainFloor(db, neo.now()),
      before,
      limit,
    )),
  ]
    .filter(keep)
    .toSorted((a, b) => newerFirst(orderOf(a), orderOf(b)));

  const dreams =
    bound === undefined
      ? await db.all<DreamRow>(
          `SELECT * FROM neo_dreams ORDER BY COALESCE(ended_at, ${OPEN_END}) DESC`,
        )
      : await db.all<DreamRow>(
          `SELECT * FROM neo_dreams WHERE started_at <= ?
           ORDER BY COALESCE(ended_at, ${OPEN_END}) DESC`,
          bound,
        );
  let page = candidates.slice(0, limit);
  for (const row of dreams) {
    const floor = page.length < limit ? -Infinity : (page.at(-1)?.at ?? 0);
    if ((row.ended_at ?? OPEN_END) < floor) break;
    const thread = isConversationId(row.conversation_id)
      ? await live.harness.conversation(row.conversation_id, context)
      : undefined;
    if (!thread) continue;
    page = [
      ...page,
      ...(await threadEvents(
        thread,
        { kind: "dream", dreamId: row.id },
        row.started_at,
        before,
        limit,
      )),
    ]
      .toSorted((a, b) => newerFirst(orderOf(a), orderOf(b)))
      .slice(0, limit);
  }

  const last = page.at(-1);
  if (!last || page.length < limit) return { events: page, next: null };

  const threads = { ...before?.threads };
  for (const event of page)
    if (event.kind === "entry")
      threads[threadKey(event.thread)] = { id: event.entryId, at: event.at };
  for (const row of dreams)
    if (row.started_at > last.at) delete threads[`dream:${row.id}`];
  return { events: page, next: { ...orderOf(last), threads } };
}

export async function debugOverview(neo: NeoAgent): Promise<DebugOverview> {
  const live = neo.services();
  const conversation = await neo.conversation();
  const self = await live.self.get();
  const config = await neo.config().catch(() => undefined);
  const resolvedAgent = await conversation.agent(context);
  return {
    generatedAt: neo.now(),
    agent: { ...self.profile, paused: self.paused },
    model: config?.model ?? null,
    thinking: config?.thinking ?? null,
    tools: resolvedAgent.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
    })),
    current: {
      turn: (await live.mailbox.currentTurn()) ?? null,
      queue: await live.mailbox.queue(),
      schedules: await live.schedules.list(),
      memories: await live.memories.list(),
    },
  };
}
