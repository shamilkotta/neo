import { Type } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { formatTime } from "../mailbox";
import { describeSpec, type Schedule, ScheduleError } from "../schedules";
import { json, refuse, type ToolServices } from "./shared";

const Window = Type.Object({
  start: Type.String({ description: "HH:MM local" }),
  end: Type.String({
    description: "HH:MM local; earlier than start spans midnight",
  }),
});

const Prompt = Type.String({
  minLength: 1,
  maxLength: 4000,
  description:
    "What you get as a message each time. Write it so you understand it without this conversation.",
});
const fields = {
  name: Type.Optional(
    Type.String({ maxLength: 80, description: "A short label." }),
  ),
  prompt: Type.Optional(Prompt),
  at: Type.Optional(
    Type.String({
      description:
        "Once, at the person's local time (2026-10-29T09:00) or an ISO time with an offset.",
    }),
  ),
  inMinutes: Type.Optional(
    Type.Number({
      exclusiveMinimum: 0,
      description: "Once, this many minutes from now.",
    }),
  ),
  everyMinutes: Type.Optional(
    Type.Integer({
      minimum: 5,
      description:
        "Repeat at a fixed interval of minutes. For anything on the calendar (daily, weekdays, a weekday at a time) use cron: intervals don't follow daylight saving.",
    }),
  ),
  cron: Type.Optional(
    Type.String({
      description:
        'Repeat on a five-field cron (minute hour day month weekday) in local time. Day and weekday must both match: "0 15 * * 5" Fridays 15:00, "0 17 * * 1-5" weekdays 17:00, "0 9 * * 1#1" first Monday, "0 9 L * *" last day of the month.',
    }),
  ),
  window: Type.Optional(
    Type.Union([Window, Type.Null()], {
      description: "Only fire inside these local hours.",
    }),
  ),
  whenBusy: Type.Optional(
    Type.Union([Type.Literal("queue"), Type.Literal("skip")], {
      description:
        "If you are busy then: queue (default; runs after) or skip this time.",
    }),
  ),
  missed: Type.Optional(
    Type.Union([Type.Literal("run"), Type.Literal("skip")], {
      description:
        "If the host was down at the time: run once late (default) or skip when closer to the next time than to the missed one.",
    }),
  ),
  quiet: Type.Optional(
    Type.Boolean({
      description:
        "You may answer exactly QUIET_OK when there is nothing to report; the turn is hidden.",
    }),
  ),
  enabled: Type.Optional(Type.Boolean()),
  maxRuns: Type.Optional(
    Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
  ),
  endsAt: Type.Optional(
    Type.Union([
      Type.String({
        description: "Stop after this time (same formats as at).",
      }),
      Type.Null(),
    ]),
  ),
};

export function scheduleTools(services: ToolServices) {
  const view = async (s: Schedule) => {
    const timezone = s.timezone ?? (await services.timezone());
    return {
      scheduleId: s.id,
      name: s.name,
      when: describeSpec(s.spec, timezone),
      ...(s.window ? { window: s.window } : {}),
      next: s.nextAt === null ? null : formatTime(s.nextAt, timezone),
      enabled: s.enabled,
      ...(s.system ? { builtIn: s.system } : {}),
      whenBusy: s.whenBusy,
      missed: s.missed,
      quiet: s.quiet,
      runs: s.runCount,
      ...(s.maxRuns !== null ? { maxRuns: s.maxRuns } : {}),
      prompt: s.prompt,
    };
  };
  const attempt = async <T>(work: () => Promise<T>) => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ScheduleError) refuse(error.message);
      throw error;
    }
  };
  return {
    create: defineTool({
      name: "create_schedule",
      description:
        "Schedule yourself: you get the prompt back as a message at that time, even if nobody writes to you. Use it for reminders and follow-ups (at or inMinutes: once) and for anything regular (everyMinutes or cron: repeating), instead of relying on the person to remind you.",
      parameters: Type.Object({ ...fields, prompt: Prompt }),
      replay: "safe",
      execute: async (args, api) => {
        const timezone = await services.timezone();
        const schedule = await attempt(() =>
          services.schedules.create(args, "agent", timezone, {
            originKey: `tool:${api.taskId}`,
          }),
        );
        await services.changed();
        return json({ created: await view(schedule) });
      },
    }),
    list: defineTool({
      name: "list_schedules",
      description:
        "List your schedules (reminders, routines, built-in dreaming): what each does and when it fires next.",
      parameters: Type.Object({
        all: Type.Optional(
          Type.Boolean({
            description: "Include finished and turned-off ones.",
          }),
        ),
      }),
      replay: "safe",
      execute: async (args) => {
        const list = await services.schedules.list(args.all ? "all" : "active");
        return json({ schedules: await Promise.all(list.map(view)) });
      },
    }),
    update: defineTool({
      name: "update_schedule",
      description:
        "Change a schedule: its timing, prompt, window or settings, or turn it off and on (enabled). Built-in schedules cannot be changed.",
      parameters: Type.Object({
        scheduleId: Type.String({ minLength: 1 }),
        ...fields,
      }),
      replay: "safe",
      execute: async (args) => {
        const { scheduleId, ...change } = args;
        const timezone = await services.timezone();
        const schedule = await attempt(() =>
          services.schedules.update(scheduleId, change, timezone),
        );
        if (!schedule) refuse("No schedule has that id.");
        await services.changed();
        return json({ updated: await view(schedule) });
      },
    }),
    remove: defineTool({
      name: "delete_schedule",
      description:
        "Delete a schedule that is no longer needed. Built-in schedules cannot be deleted.",
      parameters: Type.Object({ scheduleId: Type.String({ minLength: 1 }) }),
      replay: "safe",
      execute: async (args) => {
        const removed = await attempt(() =>
          services.schedules.remove(args.scheduleId),
        );
        if (!removed)
          return json({ deleted: args.scheduleId, note: "it was not there" });
        await services.changed();
        return json({ deleted: args.scheduleId });
      },
    }),
  };
}
