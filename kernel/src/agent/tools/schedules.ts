import { Type } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { formatTime } from "../../clock";
import { type Schedule, ScheduleInput, SchedulePrompt } from "@neo/client";
import { describeSpec, ScheduleError } from "../schedules";
import { json, refuse, type ToolServices } from "./shared";

const fields = Type.Omit(ScheduleInput, ["timezone"]).properties;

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
      parameters: Type.Object({ ...fields, prompt: SchedulePrompt }),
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
