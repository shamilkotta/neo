import { present } from "../errors";
import { Cron } from "croner";
import { ulid } from "../ids";
import type { SqliteDatabase, SqliteExecutor } from "../sql";
import {
  type MailboxMessage,
  type Schedule,
  type ScheduleInput,
  type ScheduleRun,
  ScheduleSpec,
  parseJson,
} from "@neo/client";
import type { SendInput } from "./mailbox";
export type {
  Schedule,
  ScheduleInput,
  ScheduleRun,
  ScheduleSpec,
} from "@neo/client";

export const SCHEDULES_SCHEMA = async (tx: SqliteExecutor) => {
  await tx.exec(`CREATE TABLE neo_schedules (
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
  ) STRICT`);
  await tx.exec(
    `CREATE INDEX neo_schedules_due ON neo_schedules (next_at) WHERE next_at IS NOT NULL`,
  );
  await tx.exec(`CREATE TABLE neo_schedule_runs (
    id TEXT PRIMARY KEY,
    schedule_id TEXT NOT NULL,
    due_at INTEGER NOT NULL,
    fired_at INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('sent', 'skipped', 'failed')),
    reason TEXT,
    message_id TEXT,
    UNIQUE (schedule_id, due_at)
  ) STRICT`);
};

export const QUIET_REPLY = "QUIET_OK";

export const HEARTBEAT_PROMPT = `This is your periodic heartbeat; nobody sent a message.
Look at your memories and files you keep for yourself (for example /notes) for anything due now that no schedule covers.
If something needs doing now, do it, and say briefly what you did or what the person should know.
Don't pick up past conversations: an offer or question the person didn't answer is not a request.
Your schedules (list_schedules) fire on their own: never do their work here. Only fix them: missing, wrong, or no longer needed.
If something should happen regularly, create a schedule for it instead of relying on the heartbeat.`;

export const HEARTBEAT: ScheduleInput = {
  name: "Heartbeat",
  prompt: HEARTBEAT_PROMPT,
  everyMinutes: 60,
  window: { start: "08:00", end: "22:00" },
  whenBusy: "skip",
  missed: "skip",
  quiet: true,
  enabled: true,
};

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

export type DreamOutcome = "started" | "running" | "nothing_new";

export const SCHEDULE_LIMIT = 100;
export const MIN_INTERVAL_MINUTES = 5;
const MAX_AHEAD = 366 * 24 * 60 * 60_000;
const GRACE_MS = 10 * 60_000;
const BATCH = 50;
const RETRY_MS = [60_000, 5 * 60_000, 15 * 60_000];
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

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

export interface ScheduleDelivery {
  send(input: SendInput): Promise<MailboxMessage>;
  dream(): Promise<DreamOutcome>;
  idle(): Promise<boolean>;
  waiting(messageId: string): Promise<boolean>;
  timezone(): Promise<string>;
}

export class Schedules {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly now: () => number,
  ) {}

  async get(id: string) {
    const row = await this.db.get<Row>(
      `SELECT * FROM neo_schedules WHERE id = ?`,
      id,
    );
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
    const row = await this.db.get<Row>(
      `INSERT INTO neo_schedules (id, name, prompt, spec, anchor_at, timezone, window_start, window_end,
         when_busy, missed, quiet, enabled, system, created_by, origin_key, next_at, max_runs, ends_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (system) DO NOTHING RETURNING *`,
      ulid(time),
      fields.name,
      fields.prompt,
      JSON.stringify(fields.spec),
      time,
      fields.timezone,
      fields.window?.start ?? null,
      fields.window?.end ?? null,
      fields.whenBusy,
      fields.missed,
      fields.quiet ? 1 : 0,
      fields.enabled ? 1 : 0,
      options.system ?? null,
      createdBy,
      options.originKey ?? null,
      null,
      fields.maxRuns,
      fields.endsAt,
      time,
      time,
    );
    if (!row) {
      const existing = options.system
        ? await this.system(options.system)
        : undefined;
      if (!existing) throw new ScheduleError("The schedule was not saved");
      return existing;
    }
    const created = toSchedule(row);
    await this.setNext(
      created.id,
      nextTime(created, time, time, timezone, true),
    );
    return present(await this.get(created.id), `schedule ${created.id}`);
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

  async update(id: string, change: ScheduleInput, timezone: string) {
    const current = await this.get(id);
    if (!current) return undefined;
    const time = this.now();
    const fields = resolve(current, change, time, timezone);
    const retimed =
      JSON.stringify(fields.spec) !== JSON.stringify(current.spec);
    await this.db.run(
      `UPDATE neo_schedules SET name = ?, prompt = ?, spec = ?, anchor_at = ?, timezone = ?, window_start = ?, window_end = ?,
         when_busy = ?, missed = ?, quiet = ?, enabled = ?, max_runs = ?, ends_at = ?, run_count = ?, updated_at = ?
       WHERE id = ?`,
      fields.name,
      fields.prompt,
      JSON.stringify(fields.spec),
      retimed ? time : await this.anchor(id),
      fields.timezone,
      fields.window?.start ?? null,
      fields.window?.end ?? null,
      fields.whenBusy,
      fields.missed,
      fields.quiet ? 1 : 0,
      fields.enabled ? 1 : 0,
      fields.maxRuns,
      fields.endsAt,
      retimed ? 0 : current.runCount,
      time,
      id,
    );
    const updated = present(await this.get(id), `schedule ${id}`);
    await this.setNext(
      id,
      nextTime(updated, await this.anchor(id), time, timezone, true),
    );
    return this.get(id);
  }

  async remove(id: string) {
    const current = await this.get(id);
    if (!current) return false;
    if (current.system)
      throw new ScheduleError(
        `${current.name} is built in; turn it off instead (enabled: false)`,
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
      await this.setNext(
        row.id,
        nextTime(schedule, row.anchor_at, time, timezone, true),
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
      try {
        const run = await this.fireOne(row, row.next_at, delivery, personTz);
        if (run) runs.push(run);
      } catch (error) {
        runs.push(await this.recordCrash(row, row.next_at, error));
      }
    }
    return { runs, more: due.length > BATCH };
  }

  private async fireOne(
    row: Row,
    dueAt: number,
    delivery: ScheduleDelivery,
    personTz: string,
  ) {
    const schedule = toSchedule(row);
    const time = this.now();
    const timezone = schedule.timezone ?? personTz;
    const recurring = schedule.spec.kind !== "once";
    const late = time - dueAt;

    let status: ScheduleRun["status"] = "sent";
    let reason: string | null = null;
    let message: MailboxMessage | undefined;
    if (
      recurring &&
      schedule.missed === "skip" &&
      late > graceFor(schedule, row.anchor_at, dueAt, timezone)
    )
      reason = "missed";
    else if (
      recurring &&
      schedule.window &&
      !inWindow(schedule.window, time, timezone)
    )
      reason = "outside_window";
    else if (schedule.whenBusy === "skip" && !(await delivery.idle()))
      reason = "busy";
    else if (
      recurring &&
      row.last_message_id &&
      (await delivery.waiting(row.last_message_id))
    )
      reason = "previous_pending";
    if (reason) status = "skipped";
    else if (row.system === "dream") {
      try {
        const outcome = await delivery.dream();
        if (outcome !== "started") {
          status = "skipped";
          reason = outcome;
        }
      } catch (error) {
        status = "failed";
        reason =
          error instanceof Error ? error.message.slice(0, 300) : String(error);
      }
    } else {
      try {
        message = await delivery.send({
          source: "schedule",
          text: schedule.prompt,
          meta: {
            scheduleId: schedule.id,
            name: schedule.name,
            dueAt,
            ...(late > 5 * 60_000 ? { late } : {}),
            ...(schedule.quiet ? { quiet: true } : {}),
          },
          clientId: `schedule:${schedule.id}:${dueAt}`,
        });
      } catch (error) {
        status = "failed";
        reason =
          error instanceof Error ? error.message.slice(0, 300) : String(error);
      }
    }

    const sent = status === "sent" ? 1 : 0;
    const counted = { ...schedule, runCount: schedule.runCount + sent };
    let next = nextTime(
      counted,
      row.anchor_at,
      Math.max(time, dueAt),
      timezone,
      false,
    );
    const retry = status === "failed" || (!recurring && reason === "busy");
    const delay = retry ? RETRY_MS[row.failures] : undefined;
    if (delay !== undefined) {
      const at = time + delay;
      next = next === null ? at : Math.min(next, at);
      reason = `${reason} (trying again)`;
    }
    const failures = delay !== undefined ? row.failures + 1 : 0;
    const runId = ulid(time);
    let recorded = false;
    await this.db.transaction(async (tx) => {
      const moved = await tx.get(
        `UPDATE neo_schedules SET next_at = ?, last_at = ?, run_count = run_count + ?,
           last_message_id = coalesce(?, last_message_id), failures = ?,
           enabled = CASE WHEN ? IS NULL AND ? THEN 0 ELSE enabled END
         WHERE id = ? AND next_at = ? RETURNING id`,
        next,
        time,
        sent,
        message?.id ?? null,
        failures,
        next,
        recurring ? 0 : 1,
        row.id,
        dueAt,
      );
      if (!moved) return;
      await tx.run(
        `INSERT INTO neo_schedule_runs (id, schedule_id, due_at, fired_at, status, reason, message_id)
         VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (schedule_id, due_at) DO NOTHING`,
        runId,
        row.id,
        dueAt,
        time,
        status,
        reason,
        message?.id ?? null,
      );
      recorded = true;
    });
    if (!recorded) return undefined;
    return {
      id: runId,
      scheduleId: row.id,
      dueAt,
      firedAt: time,
      status,
      reason,
      messageId: message?.id ?? null,
    };
  }

  private async recordCrash(row: Row, dueAt: number, error: unknown) {
    const time = this.now();
    const runId = ulid(time);
    const delay = RETRY_MS[row.failures];
    const reason = `${error instanceof Error ? error.message.slice(0, 300) : String(error)} (${delay === undefined ? "turned off" : "trying again"})`;
    await this.db.transaction(async (tx) => {
      await tx.run(
        `UPDATE neo_schedules SET next_at = ?, failures = failures + 1, enabled = ? WHERE id = ? AND next_at = ?`,
        delay === undefined ? null : time + delay,
        delay === undefined ? 0 : 1,
        row.id,
        dueAt,
      );
      await tx.run(
        `INSERT INTO neo_schedule_runs (id, schedule_id, due_at, fired_at, status, reason, message_id)
         VALUES (?, ?, ?, ?, 'failed', ?, NULL) ON CONFLICT (schedule_id, due_at) DO UPDATE
         SET fired_at = excluded.fired_at, reason = excluded.reason`,
        runId,
        row.id,
        dueAt,
        time,
        reason,
      );
    });
    return {
      id: runId,
      scheduleId: row.id,
      dueAt,
      firedAt: time,
      status: "failed" as const,
      reason,
      messageId: null,
    };
  }

  private async anchor(id: string) {
    const row = await this.db.get<{ a: number }>(
      `SELECT anchor_at AS a FROM neo_schedules WHERE id = ?`,
      id,
    );
    return present(row, `schedule ${id}`).a;
  }

  private async setNext(id: string, at: number | null) {
    await this.db.run(
      `UPDATE neo_schedules SET next_at = ? WHERE id = ?`,
      at,
      id,
    );
  }
}

export function nextTime(
  schedule: Schedule,
  anchorAt: number,
  from: number,
  timezone: string,
  fresh: boolean,
) {
  if (!schedule.enabled) return null;
  if (schedule.maxRuns !== null && schedule.runCount >= schedule.maxRuns)
    return null;
  const tz = schedule.timezone ?? timezone;
  let at: number | null;
  const spec = schedule.spec;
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

function cronNextInWindow(
  expr: string,
  timezone: string,
  after: number,
  window: { start: string; end: string } | null,
) {
  let at = cronNext(expr, timezone, after);
  if (!window) return at;
  for (let i = 0; at !== null && i < 2000; i++) {
    if (inWindow(window, at, timezone)) return at;
    at = cronNext(expr, timezone, at);
  }
  return null;
}

function cronNext(expr: string, timezone: string, after: number) {
  const next = new Cron(expr, {
    timezone,
    paused: true,
    legacyMode: false,
  }).nextRun(
    new Date(after),
  );
  return next ? next.getTime() : null;
}

function intoWindow(
  at: number,
  window: { start: string; end: string },
  timezone: string,
) {
  if (inWindow(window, at, timezone)) return at;
  const start = toMinutes(window.start);
  const now = minutesOfDay(at, timezone);
  const wait = (start - now + 24 * 60) % (24 * 60);
  const moved = Math.floor(at / 60_000) * 60_000 + wait * 60_000;
  for (let t = moved - 60 * 60_000, i = 0; i < 180; i++, t += 60_000)
    if (t >= at && inWindow(window, t, timezone)) return t;
  return moved;
}

export function inWindow(
  window: { start: string; end: string },
  at: number,
  timezone: string,
) {
  const now = minutesOfDay(at, timezone);
  const start = toMinutes(window.start);
  const end = toMinutes(window.end);
  if (start === end) return true;
  return start < end ? now >= start && now < end : now >= start || now < end;
}

interface Fields {
  name: string;
  prompt: string;
  spec: ScheduleSpec;
  timezone: string | null;
  window: { start: string; end: string } | null;
  whenBusy: Schedule["whenBusy"];
  missed: Schedule["missed"];
  quiet: boolean;
  enabled: boolean;
  maxRuns: number | null;
  endsAt: number | null;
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
  if (timezone !== null) checkTimezone(timezone);
  const tz = timezone ?? personTz;

  let spec: ScheduleSpec;
  if (input.at !== undefined || input.inMinutes !== undefined) {
    const at = parseTime(input, now, tz);
    if (at < now - 60_000) throw new ScheduleError("That time has passed");
    if (at > now + MAX_AHEAD)
      throw new ScheduleError("A one-time schedule is at most a year ahead");
    spec = { kind: "once", at: Math.max(at, now) };
  } else if (input.everyMinutes !== undefined) {
    if (
      !Number.isInteger(input.everyMinutes) ||
      input.everyMinutes < MIN_INTERVAL_MINUTES ||
      input.everyMinutes > 366 * 24 * 60
    )
      throw new ScheduleError(
        `everyMinutes is a whole number, at least ${MIN_INTERVAL_MINUTES}`,
      );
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
  if (prompt.length > 4_000)
    throw new ScheduleError("The prompt is too long (4000 characters)");
  const name = (
    input.name ??
    current?.name ??
    (prompt.split("\n")[0] ?? "").slice(0, 60)
  ).trim();
  if (!name || name.length > 80)
    throw new ScheduleError("The name is 1-80 characters");

  const window =
    input.window === undefined ? (current?.window ?? null) : input.window;
  if (window && (!HHMM.test(window.start) || !HHMM.test(window.end)))
    throw new ScheduleError("window.start and window.end are HH:MM");
  if (
    spec.kind === "cron" &&
    window &&
    cronNextInWindow(spec.expr, tz, now, window) === null
  )
    throw new ScheduleError(
      `cron "${spec.expr}" never fires inside ${window.start}-${window.end}`,
    );
  const whenBusy = input.whenBusy ?? current?.whenBusy ?? "queue";
  if (whenBusy !== "queue" && whenBusy !== "skip")
    throw new ScheduleError("whenBusy is queue or skip");
  const missed = input.missed ?? current?.missed ?? "run";
  if (missed !== "run" && missed !== "skip")
    throw new ScheduleError("missed is run or skip");
  const maxRuns =
    input.maxRuns === undefined ? (current?.maxRuns ?? null) : input.maxRuns;
  if (maxRuns !== null && (!Number.isInteger(maxRuns) || maxRuns < 1))
    throw new ScheduleError("maxRuns is at least 1");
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
    whenBusy,
    missed,
    quiet: input.quiet ?? current?.quiet ?? false,
    enabled: input.enabled ?? current?.enabled ?? true,
    maxRuns,
    endsAt,
  };
}

function checkTimezone(timezone: string) {
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone }).format();
  } catch {
    throw new ScheduleError(`Unknown timezone ${timezone}`);
  }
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
    throw new ScheduleError(
      `Not a cron expression: ${error instanceof Error ? error.message : expr}`,
    );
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

export function parseTime(
  input: { at?: string; inMinutes?: number },
  now: number,
  timezone: string,
) {
  if (input.inMinutes !== undefined) {
    if (!(input.inMinutes > 0))
      throw new ScheduleError("inMinutes is more than 0");
    return now + Math.round(input.inMinutes * 60_000);
  }
  const text = (input.at ?? "").trim();
  if (!text) throw new ScheduleError("Give a time");
  if (/[zZ]$|[+-]\d\d:?\d\d$/.test(text)) {
    const at = Date.parse(text);
    if (Number.isNaN(at)) throw new ScheduleError(`Not a time: ${text}`);
    return at;
  }
  const match = /^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)(?::(\d\d))?$/.exec(
    text,
  );
  if (!match)
    throw new ScheduleError(
      "A time is like 2026-10-29T09:00 (local) or has an offset",
    );
  const [y, mo, d, h, mi, s] = match.slice(1, 7).map((n) => Number(n ?? 0));
  return zonedToUtc(y ?? 0, mo ?? 0, d ?? 0, h ?? 0, mi ?? 0, s ?? 0, timezone);
}

export function zonedToUtc(
  y: number,
  mo: number,
  d: number,
  h: number,
  mi: number,
  s: number,
  timezone: string,
) {
  const wall = Date.UTC(y, mo - 1, d, h, mi, s);
  let guess = wall;
  for (let i = 0; i < 2; i++) guess = wall - offsetAt(guess, timezone);
  return guess;
}

function offsetAt(at: number, timezone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  );
  return asUtc - Math.floor(at / 1000) * 1000;
}

function minutesOfDay(at: number, timezone: string) {
  const [h, m] = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
    .format(at)
    .split(":")
    .map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

const toMinutes = (hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
};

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
