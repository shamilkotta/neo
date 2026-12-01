import { Type } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { json, refuse, type ToolServices } from "./shared";

const READ_CHARS = 8_000;
const PAGE = 20;
const STEPS = 20;

export function historyTools(services: ToolServices) {
  const ready = async () =>
    services.history.sync(await services.conversation());
  return [
    defineTool({
      name: "history_read",
      description:
        "Read your conversation history, including what was summarized out of view. Give messageId (with offset for long text) to read one message, or before (a cursor) for older messages; nothing for the newest. Captured work steps list the tools called, never raw reasoning; continue them with workStepsOffset.",
      parameters: Type.Object({
        messageId: Type.Optional(Type.Number()),
        offset: Type.Optional(Type.Number({ minimum: 0 })),
        before: Type.Optional(Type.Number()),
        workStepsOffset: Type.Optional(Type.Number({ minimum: 0 })),
      }),
      replay: "safe",
      execute: async (args) => {
        await ready();
        if (args.messageId !== undefined) {
          const line = await services.history.message(args.messageId);
          if (!line) refuse("No such message.");
          const offset = args.offset ?? 0;
          const stepsFrom = args.workStepsOffset ?? 0;
          return json({
            messageId: line.messageId,
            role: line.role,
            text: line.text.slice(offset, offset + READ_CHARS),
            offset,
            nextOffset:
              offset + READ_CHARS < line.text.length
                ? offset + READ_CHARS
                : null,
            workSteps: line.steps.slice(stepsFrom, stepsFrom + STEPS),
            nextWorkStepsOffset:
              stepsFrom + STEPS < line.steps.length ? stepsFrom + STEPS : null,
          });
        }
        const page = await services.history.page(args.before, PAGE);
        return json({
          messages: page.lines.map((l) => ({
            messageId: l.messageId,
            role: l.role,
            text: l.text.length > 1_500 ? `${l.text.slice(0, 1_500)}…` : l.text,
            truncated: l.text.length > 1_500,
            workSteps: l.steps.length,
          })),
          before: page.before,
        });
      },
    }),
  ];
}
