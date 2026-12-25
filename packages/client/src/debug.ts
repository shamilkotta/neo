import { Type, type Static, type TSchema } from "typebox";
import {
  AgentView,
  MailboxMessage,
  Memory,
  ModelRef,
  Schedule,
  ThinkingLevel,
  Turn,
} from "./types";

const Nullable = <const S extends TSchema>(schema: S) =>
  Type.Union([schema, Type.Null()]);

export const TimelineThread = Type.Union([
  Type.Object({ kind: Type.Literal("main") }),
  Type.Object({ kind: Type.Literal("dream"), dreamId: Type.String() }),
]);
export type TimelineThread = Static<typeof TimelineThread>;

export const DreamRecord = Type.Union([
  Type.Object({
    status: Type.Literal("running"),
    id: Type.String(),
    startedAt: Type.Number(),
  }),
  Type.Object({
    status: Type.Literal("completed"),
    id: Type.String(),
    startedAt: Type.Number(),
    endedAt: Type.Number(),
    report: Type.String(),
    applied: Type.Number(),
  }),
  Type.Object({
    status: Type.Literal("failed"),
    id: Type.String(),
    startedAt: Type.Number(),
    endedAt: Type.Number(),
    error: Type.String(),
  }),
]);
export type DreamRecord = Static<typeof DreamRecord>;

export const ScheduleRunStatus = Type.Union([
  Type.Literal("sent"),
  Type.Literal("skipped"),
  Type.Literal("failed"),
]);

const at = Type.Number();

export const TimelineEvent = Type.Union([
  Type.Object({ kind: Type.Literal("message"), at, message: MailboxMessage }),
  Type.Object({
    kind: Type.Literal("schedule_run"),
    at,
    scheduleId: Type.String(),
    scheduleName: Nullable(Type.String()),
    dueAt: Type.Number(),
    status: ScheduleRunStatus,
    reason: Nullable(Type.String()),
    messageId: Nullable(Type.String()),
  }),
  Type.Object({
    kind: Type.Literal("turn_started"),
    at,
    turn: Turn,
    messageIds: Type.Array(Type.String()),
  }),
  Type.Object({
    kind: Type.Literal("entry"),
    at,
    thread: TimelineThread,
    turnId: Nullable(Type.String()),
    entryId: Type.Number(),
    entryKind: Type.String(),
    messages: Type.Array(Type.Unknown()),
    data: Type.Unknown(),
  }),
  Type.Object({ kind: Type.Literal("turn_ended"), at, turn: Turn }),
  Type.Object({ kind: Type.Literal("dream_started"), at, dream: DreamRecord }),
  Type.Object({ kind: Type.Literal("dream_ended"), at, dream: DreamRecord }),
  Type.Object({
    kind: Type.Literal("sent"),
    at,
    id: Type.String(),
    recipients: Type.Unknown(),
    expectsReply: Type.Boolean(),
  }),
  Type.Object({
    kind: Type.Literal("reply"),
    at,
    sentId: Type.String(),
    from: Type.Object({ id: Type.String(), name: Type.String() }),
    replyKind: Type.String(),
    text: Type.String(),
  }),
  Type.Object({
    kind: Type.Literal("memory"),
    at,
    change: Type.Union([Type.Literal("created"), Type.Literal("updated")]),
    memory: Memory,
  }),
]);
export type TimelineEvent = Static<typeof TimelineEvent>;

export const DebugOverview = Type.Object({
  generatedAt: Type.Number(),
  agent: AgentView,
  model: Nullable(ModelRef),
  thinking: Nullable(ThinkingLevel),
  tools: Type.Array(
    Type.Object({ name: Type.String(), description: Type.String() }),
  ),
  current: Type.Object({
    turn: Nullable(Turn),
    queue: Type.Array(MailboxMessage),
    schedules: Type.Array(Schedule),
    memories: Type.Array(Memory),
  }),
});
export type DebugOverview = Static<typeof DebugOverview>;

export const DebugCursor = Type.Object({
  at: Type.Number(),
  rank: Type.Integer(),
  key: Type.String(),
  threads: Type.Record(
    Type.String(),
    Type.Object({ id: Type.Integer(), at: Type.Number() }),
  ),
});
export type DebugCursor = Static<typeof DebugCursor>;

export const DebugEvents = Type.Object({
  events: Type.Array(TimelineEvent),
  next: Nullable(DebugCursor),
});
export type DebugEvents = Static<typeof DebugEvents>;

export const DebugFile = Type.Object({
  path: Type.String(),
  name: Type.String(),
  kind: Type.Union([Type.Literal("file"), Type.Literal("directory")]),
  size: Type.Number(),
  mtimeMs: Type.Number(),
});
export type DebugFile = Static<typeof DebugFile>;

export const DebugDirectory = Type.Object({
  path: Type.String(),
  entries: Type.Array(DebugFile),
  next: Nullable(Type.String()),
});
export type DebugDirectory = Static<typeof DebugDirectory>;
