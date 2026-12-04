import {
  type MailboxMessage,
  MIN_INTERVAL_MINUTES,
  type Schedule,
  type ScheduleInput,
  type ScheduleRun,
  ScheduleSpec,
  type TimeWindow,
  parseJson,
} from "@neo/client";
import {
  cronNext,
  cronNextInWindow,
  inWindow,
  intoWindow,
  isTimezone,
  zonedToUtc,
} from "../clock";
import { errorText } from "../errors";
import { ulid } from "../ids";
import type { SqliteDatabase } from "../sql";
import type { SendInput } from "./mailbox";

export const QUIET_REPLY = "QUIET_OK";

export const DREAM: ScheduleInput = {
  name: "Dreaming",
  prompt:
    "Check memories against the history, consolidate them and keep the wiki.",
  cron: "30 3 * * *",
  whenBusy: "queue",
  missed: "run",
  quiet: true,
  enabled: true,
};

const SCHEDULE_LIMIT = 100;
const MAX_AHEAD = 366 * 24 * 60 * 60_000;
const GRACE_MS = 10 * 60_000;
const LATE_MS = 5 * 60_000;
const BATCH = 50;
const RETRY_MS = [60_000, 5 * 60_000, 15 * 60_000];

export class ScheduleError extends Error {}

interface Row {
  id: string;
  name: string;
  prompt: string;
  spec: string;
  anchor_at: number;
  timezone: string | null;
  window_start: string | null;
  window_end: string | null;
  when_busy: Schedule["whenBusy"];
  missed: Schedule["missed"];
  quiet: number;
  enabled: number;
  system: string | null;
  created_by: Schedule["createdBy"];
  next_at: number | null;
  last_at: number | null;
  last_message_id: string | null;
  run_count: number;
  failures: number;
  max_runs: number | null;
  ends_at: number | null;
  created_at: number;
  updated_at: number;
}

interface ScheduleDelivery {
  send(input: SendInput): Promise<MailboxMessage>;
  dream(): Promise<"started" | "running" | "nothing_new">;
  idle(): Promise<boolean>;
  waiting(messageId: string): Promise<boolean>;
  timezone(): Promise<string>;
}

type Attempt =
  | { status: "sent"; messageId: string | null }
  | { status: "skipped" | "failed"; reason: string };

interface Outcome {
  status: ScheduleRun["status"];
  reason: string | null;
  messageId: string | null;
  next: number | null;
  sent: boolean;
  failures: number;
  disable: boolean;
}

export class Schedules {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly now: () => number,
  ) {}

  async get(id: string) {
    const row = await this.row(id);
    return row ? toSchedule(row) : undefined;
  }

  async list(which: "active" | "all" = "all") {
    const rows = await this.db.all<Row>(
      `SELECT * FROM neo_schedules ${which === "active" ? "WHERE next_at IS NOT NULL" : ""}
       ORDER BY next_at IS NULL, next_at, updated_at DESC LIMIT 300`,
    );
    return rows.map(toSchedule);
  }

  async next() {
    const row = await this.db.get<{ at: number | null }>(
      `SELECT min(next_at) AS at FROM neo_schedules WHERE next_at IS NOT NULL`,
    );
    return row?.at ?? undefined;
  }

  async create(
    input: ScheduleInput,
    createdBy: Schedule["createdBy"],
    timezone: string,
    options: { originKey?: string; system?: string } = {},
  ) {
    if (options.originKey) {
      const existing = await this.db.get<Row>(
        `SELECT * FROM neo_schedules WHERE origin_key = ?`,
        options.originKey,
      );
      if (existing) return toSchedule(existing);
    }
    const active = await this.db.get<{ n: number }>(
      `SELECT count(*) AS n FROM neo_schedules WHERE next_at IS NOT NULL`,
    );
    if ((active?.n ?? 0) >= SCHEDULE_LIMIT)
      throw new ScheduleError(
        `At most ${SCHEDULE_LIMIT} schedules can be active; delete or turn off some first`,
      );
    const time = this.now();
    const fields = resolve(undefined, input, time, timezone);
    const next = nextTime({ ...fields, runCount: 0 }, time, time, timezone, true);
    const columns = columnsOf(fields);
    const row = await this.db.get<Row>(
      `INSERT INTO neo_schedules (id, anchor_at, system, created_by, origin_key, next_at, created_at, updated_at,
         ${columns.map(([column]) => column).join(", ")})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${columns.map(() => "?").join(", ")})
       ON CONFLICT (system) DO NOTHING RETURNING *`,
      ulid(time),
      time,
      options.system ?? null,
      createdBy,
      options.originKey ?? null,
      next,
      time,
      time,
      ...columns.map(([, value]) => value),
    );
    if (row) return toSchedule(row);
    const existing = options.system
      ? await this.system(options.system)
      : undefined;
    if (!existing) throw new ScheduleError("The schedule was not saved");
    return existing;
  }

  async ensureSystem(key: string, defaults: ScheduleInput, timezone: string) {
    return (
      (await this.system(key)) ??
      this.create(defaults, "system", timezone, { system: key })
    );
  }

  async system(key: string) {
    const row = await this.db.get<Row>(
      `SELECT * FROM neo_schedules WHERE system = ?`,
      key,
    );
    return row ? toSchedule(row) : undefined;
  }

  async update(
    id: string,
    change: ScheduleInput,
    timezone: string,
    options: { builtIn?: boolean } = {},
  ) {
    const row = await this.row(id);
    if (!row) return undefined;
    const current = toSchedule(row);
    if (current.system && !options.builtIn)
      throw new ScheduleError(
        `${current.name} is built in and cannot be changed`,
      );
    const time = this.now();
    const fields = resolve(current, change, time, timezone);
    const retimed =
      JSON.stringify(fields.spec) !== JSON.stringify(current.spec);
    const anchor = retimed ? time : row.anchor_at;
    const runCount = retimed ? 0 : current.runCount;
    const next = nextTime({ ...fields, runCount }, anchor, time, timezone, true);
    const columns = columnsOf(fields);
    const updated = await this.db.get<Row>(
      `UPDATE neo_schedules SET ${columns.map(([column]) => `${column} = ?`).join(", ")},
         anchor_at = ?, run_count = ?, next_at = ?, updated_at = ?
       WHERE id = ? RETURNING *`,
      ...columns.map(([, value]) => value),
      anchor,
      runCount,
      next,
      time,
      id,
    );
    return updated ? toSchedule(updated) : undefined;
  }

  async remove(id: string) {
    const current = await this.get(id);
    if (!current) return false;
    if (current.system)
      throw new ScheduleError(
        `${current.name} is built in and cannot be deleted`,
      );
    await this.db.transaction(async (tx) => {
      await tx.run(`DELETE FROM neo_schedules WHERE id = ?`, id);
      await tx.run(`DELETE FROM neo_schedule_runs WHERE schedule_id = ?`, id);
    });
    return true;
  }

  async retime(timezone: string) {
    const time = this.now();
    const rows = await this.db.all<Row>(
      `SELECT * FROM neo_schedules WHERE next_at IS NOT NULL AND timezone IS NULL`,
    );
    for (const row of rows) {
      const schedule = toSchedule(row);
      if (schedule.spec.kind === "once") continue;
      await this.db.run(
        `UPDATE neo_schedules SET next_at = ? WHERE id = ?`,
        nextTime(schedule, row.anchor_at, time, timezone, true),
        row.id,
      );
    }
  }

  async dueNow(id: string, ago = 1) {
    const row = await this.db.get(
      `UPDATE neo_schedules SET next_at = ? WHERE id = ? AND next_at IS NOT NULL RETURNING id`,
      this.now() - ago,
      id,
    );
    return row !== undefined;
  }

  async fire(
    delivery: ScheduleDelivery,
  ): Promise<{ runs: ScheduleRun[]; more: boolean }> {
    const due = await this.db.all<Row>(
      `SELECT * FROM neo_schedules WHERE next_at IS NOT NULL AND next_at <= ? ORDER BY next_at LIMIT ?`,
      this.now(),
      BATCH + 1,
    );
    const runs: ScheduleRun[] = [];
    const personTz = await delivery.timezone();
    for (const row of due.slice(0, BATCH)) {
      if (row.next_at === null) continue;
      const dueAt = row.next_at;
      let run: ScheduleRun | undefined;
      try {
        const outcome = await this.fireOne(row, dueAt, delivery, personTz);
        run = await this.record(row, dueAt, outcome);
      } catch (error) {
        run = await this.record(row, dueAt, this.crashed(row, error));
      }
      if (run) runs.push(run);
    }
    return { runs, more: due.length > BATCH };
  }

  private async fireOne(
    row: Row,
    dueAt: number,
    delivery: ScheduleDelivery,
    personTz: string,
  ): Promise<Outcome> {
    const schedule = toSchedule(row);
    const time = this.now();
    const timezone = schedule.timezone ?? personTz;
    const recurring = schedule.spec.kind !== "once";
    const attempt = await this.attempt(row, schedule, dueAt, delivery, timezone);
    const sent = attempt.status === "sent";
    let next = nextTime(
      { ...schedule, runCount: schedule.runCount + (sent ? 1 : 0) },
      row.anchor_at,
      Math.max(time, dueAt),
      timezone,
      false,
    );
    const retry =
      attempt.status === "failed" ||
      (!recurring && attempt.status === "skipped" && attempt.reason === "busy");
    const delay = retry ? RETRY_MS[row.failures] : undefined;
    if (delay !== undefined) next = Math.min(next ?? Infinity, time + delay);
    return {
      status: attempt.status,
      reason:
        attempt.status === "sent"
          ? null
          : delay === undefined
            ? attempt.reason
            : `${attempt.reason} (trying again)`,
      messageId: attempt.status === "sent" ? attempt.messageId : null,
      next,
      sent,
      failures: delay === undefined ? 0 : row.failures + 1,
      disable: next === null && !recurring,
    };
  }

  private async attempt(
    row: Row,
    schedule: Schedule,
    dueAt: number,
    delivery: ScheduleDelivery,
    timezone: string,
  ): Promise<Attempt> {
    const reason = await this.skipReason(row, schedule, dueAt, delivery, timezone);
    if (reason) return { status: "skipped", reason };
    try {
      if (row.system === "dream") {
        const outcome = await delivery.dream();
        return outcome === "started"
          ? { status: "sent", messageId: null }
          : { status: "skipped", reason: outcome };
      }
      const late = this.now() - dueAt;
      const message = await delivery.send({
        source: "schedule",
        text: schedule.prompt,
        meta: {
          scheduleId: schedule.id,
          name: schedule.name,
          dueAt,
          ...(late > LATE_MS ? { late } : {}),
          ...(schedule.quiet ? { quiet: true } : {}),
        },
        clientId: `schedule:${schedule.id}:${dueAt}`,
      });
      return { status: "sent", messageId: message.id };
    } catch (error) {
      return { status: "failed", reason: brief(error) };
    }
  }

  private async skipReason(
    row: Row,
    schedule: Schedule,
    dueAt: number,
    delivery: ScheduleDelivery,
    timezone: string,
  ) {
    const time = this.now();
    const recurring = schedule.spec.kind !== "once";
    if (
      recurring &&
      schedule.missed === "skip" &&
      time - dueAt > graceFor(schedule, row.anchor_at, dueAt, timezone)
    )
      return "missed";
    if (recurring && schedule.window && !inWindow(schedule.window, time, timezone))
      return "outside_window";
    if (schedule.whenBusy === "skip" && !(await delivery.idle())) return "busy";
    if (
      recurring &&
      row.last_message_id &&
      (await delivery.waiting(row.last_message_id))
    )
      return "previous_pending";
    return undefined;
  }

  private crashed(row: Row, error: unknown): Outcome {
    const delay = RETRY_MS[row.failures];
    return {
      status: "failed",
      reason: `${brief(error)} (${delay === undefined ? "turned off" : "trying again"})`,
      messageId: null,
      next: delay === undefined ? null : this.now() + delay,
      sent: false,
      failures: row.failures + 1,
      disable: delay === undefined,
    };
  }

  private async record(row: Row, dueAt: number, outcome: Outcome) {
    const time = this.now();
    const runId = ulid(time);
    const recorded = await this.db.transaction(async (tx) => {
      const moved = await tx.get(
        `UPDATE neo_schedules SET next_at = ?, last_at = ?, run_count = run_count + ?,
           last_message_id = coalesce(?, last_message_id), failures = ?,
           enabled = CASE WHEN ? THEN 0 ELSE enabled END
         WHERE id = ? AND next_at = ? RETURNING id`,
        outcome.next,
        time,
        outcome.sent ? 1 : 0,
        outcome.messageId,
        outcome.failures,
        outcome.disable ? 1 : 0,
        row.id,
        dueAt,
      );
      if (!moved) return false;
      await tx.run(
        `INSERT INTO neo_schedule_runs (id, schedule_id, due_at, fired_at, status, reason, message_id)
         VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (schedule_id, due_at) DO NOTHING`,
        runId,
        row.id,
        dueAt,
        time,
        outcome.status,
        outcome.reason,
        outcome.messageId,
      );
      return true;
    });
    if (!recorded) return undefined;
    return {
      id: runId,
      scheduleId: row.id,
      dueAt,
      firedAt: time,
      status: outcome.status,
      reason: outcome.reason,
      messageId: outcome.messageId,
    };
  }

  private row(id: string) {
    return this.db.get<Row>(`SELECT * FROM neo_schedules WHERE id = ?`, id);
  }
}

const brief = (error: unknown) => errorText(error).slice(0, 300);

type Timing = Pick<
  Schedule,
  "enabled" | "maxRuns" | "runCount" | "timezone" | "spec" | "window" | "endsAt"
>;

function nextTime(
  schedule: Timing,
  anchorAt: number,
  from: number,
  timezone: string,
  fresh: boolean,
) {
  if (!schedule.enabled) return null;
  if (schedule.maxRuns !== null && schedule.runCount >= schedule.maxRuns)
    return null;
  const tz = schedule.timezone ?? timezone;
  const spec = schedule.spec;
  let at: number | null;
  if (spec.kind === "once")
    at = fresh && schedule.runCount === 0 ? Math.max(spec.at, from) : null;
  else if (spec.kind === "every") {
    const step = spec.minutes * 60_000;
    const base = anchorAt || from;
    at = base + Math.max(1, Math.floor((from - base) / step) + 1) * step;
    if (schedule.window) at = intoWindow(at, schedule.window, tz);
  } else at = cronNextInWindow(spec.expr, tz, from, schedule.window);
  if (at !== null && schedule.endsAt !== null && at > schedule.endsAt)
    return null;
  return at;
}

function graceFor(
  schedule: Schedule,
  anchorAt: number,
  dueAt: number,
  timezone: string,
) {
  const following = nextTime(
    { ...schedule, enabled: true, maxRuns: null, endsAt: null },
    anchorAt,
    dueAt,
    timezone,
    false,
  );
  return following === null
    ? GRACE_MS
    : Math.max(GRACE_MS, (following - dueAt) / 2);
}

interface Fields {
  name: string;
  prompt: string;
  spec: ScheduleSpec;
  timezone: string | null;
  window: TimeWindow | null;
  whenBusy: Schedule["whenBusy"];
  missed: Schedule["missed"];
  quiet: boolean;
  enabled: boolean;
  maxRuns: number | null;
  endsAt: number | null;
}

function columnsOf(fields: Fields) {
  return Object.entries({
    name: fields.name,
    prompt: fields.prompt,
    spec: JSON.stringify(fields.spec),
    timezone: fields.timezone,
    window_start: fields.window?.start ?? null,
    window_end: fields.window?.end ?? null,
    when_busy: fields.whenBusy,
    missed: fields.missed,
    quiet: fields.quiet ? 1 : 0,
    enabled: fields.enabled ? 1 : 0,
    max_runs: fields.maxRuns,
    ends_at: fields.endsAt,
  });
}

function resolve(
  current: Schedule | undefined,
  input: ScheduleInput,
  now: number,
  personTz: string,
): Fields {
  const timing = [
    input.at,
    input.inMinutes,
    input.everyMinutes,
    input.cron,
  ].filter((v) => v !== undefined).length;
  if (timing > 1)
    throw new ScheduleError("Give one of at, inMinutes, everyMinutes or cron");
  const timezone =
    input.timezone === undefined ? (current?.timezone ?? null) : input.timezone;
  if (timezone !== null && !isTimezone(timezone))
    throw new ScheduleError(`Unknown timezone ${timezone}`);
  const tz = timezone ?? personTz;

  let spec: ScheduleSpec;
  if (input.at !== undefined || input.inMinutes !== undefined) {
    const at = parseTime(input, now, tz);
    if (at < now - 60_000) throw new ScheduleError("That time has passed");
    if (at > now + MAX_AHEAD)
      throw new ScheduleError("A one-time schedule is at most a year ahead");
    spec = { kind: "once", at: Math.max(at, now) };
  } else if (input.everyMinutes !== undefined) {
    spec = { kind: "every", minutes: input.everyMinutes };
  } else if (input.cron !== undefined) {
    spec = { kind: "cron", expr: checkCron(input.cron.trim(), tz, now) };
  } else if (current) spec = current.spec;
  else throw new ScheduleError("Say when: at, inMinutes, everyMinutes or cron");

  const prompt = (input.prompt ?? current?.prompt ?? "").trim();
  if (!prompt)
    throw new ScheduleError(
      "The prompt is empty: say what the agent should do then",
    );
  const name = (
    input.name ??
    current?.name ??
    (prompt.split("\n")[0] ?? "").slice(0, 60)
  ).trim();
  if (!name) throw new ScheduleError("The name is 1-80 characters");

  const window =
    input.window === undefined ? (current?.window ?? null) : input.window;
  if (
    spec.kind === "cron" &&
    window &&
    cronNextInWindow(spec.expr, tz, now, window) === null
  )
    throw new ScheduleError(
      `cron "${spec.expr}" never fires inside ${window.start}-${window.end}`,
    );
  const endsAt =
    input.endsAt === undefined
      ? (current?.endsAt ?? null)
      : input.endsAt === null
        ? null
        : parseTime({ at: input.endsAt }, now, tz);
  return {
    name,
    prompt,
    spec,
    timezone,
    window,
    whenBusy: input.whenBusy ?? current?.whenBusy ?? "queue",
    missed: input.missed ?? current?.missed ?? "run",
    quiet: input.quiet ?? current?.quiet ?? false,
    enabled: input.enabled ?? current?.enabled ?? true,
    maxRuns:
      input.maxRuns === undefined ? (current?.maxRuns ?? null) : input.maxRuns,
    endsAt,
  };
}

function checkCron(expr: string, timezone: string, now: number) {
  if (expr.split(/\s+/).length !== 5)
    throw new ScheduleError(
      "cron has five fields: minute hour day month weekday",
    );
  let first: number | null;
  try {
    first = cronNext(expr, timezone, now);
  } catch (error) {
    throw new ScheduleError(`Not a cron expression: ${errorText(error)}`);
  }
  if (first === null)
    throw new ScheduleError("That cron expression never fires");
  let previous = first;
  for (let i = 0; i < 5; i++) {
    const next = cronNext(expr, timezone, previous);
    if (next === null) break;
    if (next - previous < MIN_INTERVAL_MINUTES * 60_000)
      throw new ScheduleError(
        `A schedule fires at most every ${MIN_INTERVAL_MINUTES} minutes`,
      );
    previous = next;
  }
  return expr;
}

const LOCAL_TIME = /^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)(?::(\d\d))?$/;

function parseTime(
  input: { at?: string; inMinutes?: number },
  now: number,
  timezone: string,
) {
  if (input.inMinutes !== undefined)
    return now + Math.round(input.inMinutes * 60_000);
  const text = (input.at ?? "").trim();
  if (!text) throw new ScheduleError("Give a time");
  if (/[zZ]$|[+-]\d\d:?\d\d$/.test(text)) {
    const at = Date.parse(text);
    if (Number.isNaN(at)) throw new ScheduleError(`Not a time: ${text}`);
    return at;
  }
  const match = LOCAL_TIME.exec(text);
  if (!match)
    throw new ScheduleError(
      "A time is like 2026-10-29T09:00 (local) or has an offset",
    );
  const [y = 0, mo = 0, d = 0, h = 0, mi = 0, s = 0] = match
    .slice(1, 7)
    .map((n) => Number(n ?? 0));
  return zonedToUtc({ y, mo, d, h, mi, s }, timezone);
}

export function describeSpec(spec: ScheduleSpec, timezone: string) {
  if (spec.kind === "once") return `once at ${new Date(spec.at).toISOString()}`;
  if (spec.kind === "every") return `every ${spec.minutes} minutes`;
  return `cron "${spec.expr}" (${timezone})`;
}

function toSchedule(row: Row) {
  return {
    id: row.id,
    name: row.name,
    prompt: row.prompt,
    spec: parseJson(ScheduleSpec, row.spec),
    timezone: row.timezone,
    window:
      row.window_start && row.window_end
        ? { start: row.window_start, end: row.window_end }
        : null,
    whenBusy: row.when_busy,
    missed: row.missed,
    quiet: row.quiet === 1,
    enabled: row.enabled === 1,
    system: row.system,
    createdBy: row.created_by,
    nextAt: row.next_at,
    lastAt: row.last_at,
    runCount: row.run_count,
    maxRuns: row.max_runs,
    endsAt: row.ends_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
