import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, EntryRecord } from "@earendil-works/pi-durable";
import {
  type DebugDump,
  parse,
  parseJson,
  type TimelineEvent,
  type TimelineThread,
} from "@neo/client";
import { Type } from "typebox";
import type { NeoAgent } from "../neo";
import { isConversationId } from "../pi-ids";
import { INPUT_ENTRY, InputEntryData } from "./mailbox";

const PAGE = 500;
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

async function* oldestFirst(conversation: Conversation) {
  let cursor: Parameters<Conversation["entries"]>[2];
  for (;;) {
    const page = await conversation.entries(
      { order: "ascending" },
      PAGE,
      cursor,
      context,
    );
    yield* page.items;
    if (!page.next || page.items.length === 0) return;
    cursor = page.next;
  }
}

function stampOf(entry: EntryRecord) {
  for (const message of entry.model ?? [])
    if (typeof message.timestamp === "number") return message.timestamp;
  return undefined;
}

async function threadEvents(
  conversation: Conversation,
  thread: TimelineThread,
  start: number,
) {
  const events: TimelineEvent[] = [];
  let at = start;
  let turnId: string | null = null;
  for await (const entry of oldestFirst(conversation)) {
    if (entry.kind === INPUT_ENTRY)
      turnId = parse(InputEntryData, entry.data).turnId;
    at = Math.max(at, stampOf(entry) ?? at);
    events.push({
      kind: "entry",
      at,
      thread,
      turnId: thread.kind === "main" ? turnId : null,
      entryId: entry.id,
      entryKind: entry.kind,
      messages: [...(entry.model ?? [])],
      data: entry.data ?? null,
    });
  }
  return events;
}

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
const RunRow = Type.Object({
  schedule_id: Type.String(),
  name: Type.Union([Type.String(), Type.Null()]),
  due_at: Type.Number(),
  fired_at: Type.Number(),
  status: Type.Union([
    Type.Literal("sent"),
    Type.Literal("skipped"),
    Type.Literal("failed"),
  ]),
  reason: Type.Union([Type.String(), Type.Null()]),
  message_id: Type.Union([Type.String(), Type.Null()]),
});

export async function debugDump(
  neo: NeoAgent,
): Promise<DebugDump> {
  const live = neo.services();
  const { db } = neo.host;
  const conversation = await neo.conversation();
  const self = await live.self.get();
  const config = await neo.config().catch(() => undefined);
  const resolved = await conversation.agent(context);
  const { messages, turns } = await live.mailbox.history();
  const memories = await live.memories.list();
  const dreams = await live.dreams.history();

  const events: TimelineEvent[] = [];
  for (const message of messages)
    events.push({ kind: "message", at: message.createdAt, message });

  const runs = await db.all(
    `SELECT r.schedule_id, s.name, r.due_at, r.fired_at, r.status, r.reason, r.message_id
     FROM neo_schedule_runs r LEFT JOIN neo_schedules s ON s.id = r.schedule_id`,
  );
  const arrived = new Map(messages.map((m) => [m.id, m.createdAt]));
  for (const raw of runs) {
    const run = parse(RunRow, raw);
    const sentAt = run.message_id ? arrived.get(run.message_id) : undefined;
    events.push({
      kind: "schedule_run",
      at: Math.min(run.fired_at, sentAt ?? run.fired_at),
      scheduleId: run.schedule_id,
      scheduleName: run.name,
      dueAt: run.due_at,
      status: run.status,
      reason: run.reason,
      messageId: run.message_id,
    });
  }

  const byTurn = new Map<string, string[]>();
  for (const message of messages)
    if (message.turnId)
      byTurn.set(message.turnId, [
        ...(byTurn.get(message.turnId) ?? []),
        message.id,
      ]);
  for (const turn of turns) {
    events.push({
      kind: "turn_started",
      at: turn.startedAt,
      turn,
      messageIds: byTurn.get(turn.id) ?? [],
    });
    if (turn.endedAt !== null)
      events.push({ kind: "turn_ended", at: turn.endedAt, turn });
  }

  const firstAt = Math.min(
    ...messages.map((m) => m.createdAt),
    ...turns.map((t) => t.startedAt),
    neo.now(),
  );
  events.push(...(await threadEvents(conversation, { kind: "main" }, firstAt)));

  for (const { dream, conversationId } of dreams) {
    events.push({ kind: "dream_started", at: dream.startedAt, dream });
    if (dream.status !== "running")
      events.push({ kind: "dream_ended", at: dream.endedAt, dream });
    const thread = isConversationId(conversationId)
      ? await live.harness.conversation(conversationId, context)
      : undefined;
    if (thread)
      events.push(
        ...(await threadEvents(
          thread,
          { kind: "dream", dreamId: dream.id },
          dream.startedAt,
        )),
      );
  }

  for (const raw of await db.all(`SELECT * FROM neo_sent`)) {
    const sent = parse(SentRow, raw);
    events.push({
      kind: "sent",
      at: sent.created_at,
      id: sent.id,
      recipients: parseJson(Type.Unknown(), sent.recipients),
      expectsReply: sent.expects_reply === 1,
    });
  }
  for (const raw of await db.all(`SELECT * FROM neo_replies`)) {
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

  for (const memory of memories) {
    events.push({
      kind: "memory",
      at: memory.createdAt,
      change: "created",
      memory,
    });
    if (memory.updatedAt !== memory.createdAt)
      events.push({
        kind: "memory",
        at: memory.updatedAt,
        change: "updated",
        memory,
      });
  }

  const ordered = events
    .map((event, index) => ({ event, index }))
    .toSorted(
      (a, b) =>
        a.event.at - b.event.at ||
        RANK[a.event.kind] - RANK[b.event.kind] ||
        a.index - b.index,
    )
    .map(({ event }) => event);

  return {
    version: 1,
    generatedAt: neo.now(),
    agent: { ...self.profile, paused: self.paused },
    model: config?.model ?? null,
    thinking: config?.thinking ?? null,
    tools: resolved.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
    })),
    current: {
      turn: (await live.mailbox.currentTurn()) ?? null,
      queue: await live.mailbox.queue(),
      schedules: await live.schedules.list(),
      memories,
    },
    events: ordered,
  };
}
