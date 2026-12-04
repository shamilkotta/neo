import { Type } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import type { Memory } from "@neo/client";
import { MEMORY_LIMIT } from "../../services/memory";
import { searchWiki } from "../wiki";
import { json, stageKey, type ToolServices } from "./shared";

const inclusion = Type.Union([
  Type.Literal("essential"),
  Type.Literal("searchable"),
]);

const basis = Type.Union(
  [Type.Literal("person"), Type.Literal("checked"), Type.Literal("inferred")],
  {
    description:
      'How you know it: "person" when they said it, "checked" when a message, file or result you saw shows it, "inferred" when you concluded it yourself and it is not confirmed.',
  },
);

const view = (m: Memory) => ({
  memoryId: m.id,
  text: m.text,
  inclusion: m.kind,
  basis: m.basis,
  sourceMessageId: m.sourceMessageId,
  userControlled: m.userControlled,
  revision: m.revision,
  updatedAt: new Date(m.updatedAt).toISOString(),
  checkedAt: m.checkedAt === null ? null : new Date(m.checkedAt).toISOString(),
});

export function memoryTools(services: ToolServices) {
  return [
    defineTool({
      name: "remember",
      description:
        "Stage one short, durable memory for yourself, with how you know it. For a new memory, leave out memoryId. Pass memoryId only to correct or consolidate an existing memory, with an id returned by recall or list_memories; never make one up. New entries are searchable unless inclusion is essential (in every prompt, within a budget); essential requests that do not fit stay searchable. The change commits only if the current turn completes.",
      parameters: Type.Object({
        text: Type.String({ minLength: 1, maxLength: 500 }),
        basis,
        sourceMessageId: Type.Optional(
          Type.Number({
            description:
              "The history message that shows it (a messageId from recall or history_read).",
          }),
        ),
        memoryId: Type.Optional(
          Type.String({
            description:
              "Only the id of an existing memory, from recall or list_memories. Omit for a new memory.",
          }),
        ),
        inclusion: Type.Optional(inclusion),
      }),
      replay: "safe",
      execute: async (args, api) =>
        json(
          await services.memories.stageRemember(
            await stageKey(services, api.conversationId),
            api.callId,
            {
              text: args.text,
              basis: args.basis,
              ...(args.sourceMessageId !== undefined
                ? { sourceMessageId: args.sourceMessageId }
                : {}),
              ...(args.memoryId ? { memoryId: args.memoryId } : {}),
              ...(args.inclusion ? { inclusion: args.inclusion } : {}),
            },
          ),
        ),
    }),
    defineTool({
      name: "forget_memory",
      description:
        "Stage deletion of one saved memory when the person asks you to forget it, or when it is stale, wrong, no longer useful, or merged into another. Prune freely; do not wait for the limit. The change commits only if the current turn completes.",
      parameters: Type.Object({ memoryId: Type.String({ minLength: 1 }) }),
      replay: "safe",
      execute: async (args, api) =>
        json(
          await services.memories.stageForget(
            await stageKey(services, api.conversationId),
            api.callId,
            args.memoryId,
          ),
        ),
    }),
    defineTool({
      name: "recall",
      description:
        "Search everything you know at once: your saved memories, your wiki pages and your whole conversation history with the person (including what was summarized out of view). Use it when a past preference, decision or fact can help. Terms are literal words (prefixes match). No match means the fact was not found; do not invent it. Page older history with historyBefore; read full text with history_read or read.",
      parameters: Type.Object({
        query: Type.String({ minLength: 1, maxLength: 500 }),
        historyBefore: Type.Optional(
          Type.Number({
            description: "nextHistoryBefore from an earlier result",
          }),
        ),
        limit: Type.Optional(Type.Number({ minimum: 1, maximum: 20 })),
      }),
      replay: "safe",
      execute: async (args) => {
        const limit = args.limit ?? 6;
        await services.history.sync(await services.conversation());
        const memories =
          args.historyBefore === undefined
            ? await services.memories.search(args.query, limit)
            : [];
        await services.memories.used(memories.map((m) => m.id));
        const wiki =
          args.historyBefore === undefined
            ? await searchWiki(services.vfs, args.query, limit)
            : [];
        const history = await services.history.search(args.query, {
          ...(args.historyBefore !== undefined
            ? { before: args.historyBefore }
            : {}),
          limit,
        });
        return json({
          memories: memories.map(view),
          wiki,
          history,
          nextHistoryBefore:
            history.length === limit
              ? (history.at(-1)?.messageId ?? null)
              : null,
        });
      },
    }),
    defineTool({
      name: "list_memories",
      description:
        "Read a page of your saved memories for review or maintenance. Pass nextCursor as after to continue. recall is usually better for a specific fact.",
      parameters: Type.Object({
        after: Type.Optional(Type.Union([Type.String(), Type.Null()])),
      }),
      replay: "safe",
      execute: async (args) => {
        const page = await services.memories.page(args.after ?? null);
        return json({
          memories: page.memories.map(view),
          nextCursor: page.nextCursor,
          total: await services.memories.count(),
          limit: MEMORY_LIMIT,
        });
      },
    }),
    defineTool({
      name: "set_memory_inclusion",
      description:
        "Stage which memories are in every prompt. Use essential only for facts needed across tasks, searchable for the rest. Give each memory's current revision (from recall or list_memories). Changes commit together after a successful turn, within the prompt budget. The person's own choices cannot be changed. This never deletes memory text.",
      parameters: Type.Object({
        changes: Type.Array(
          Type.Object({
            memoryId: Type.String(),
            inclusion,
            expectedRevision: Type.Number({ minimum: 0 }),
          }),
          { minItems: 1, maxItems: 25 },
        ),
      }),
      replay: "safe",
      execute: async (args, api) =>
        json(
          await services.memories.stageSelection(
            await stageKey(services, api.conversationId),
            api.callId,
            args.changes,
          ),
        ),
    }),
  ];
}

export function dreamTools(services: ToolServices) {
  return [
    defineTool({
      name: "confirm_memories",
      description:
        "Mark memories you checked against the history or a file and found still right, so later dreams check others first. Do not confirm what you did not check.",
      parameters: Type.Object({
        memoryIds: Type.Array(Type.String({ minLength: 1 }), {
          minItems: 1,
          maxItems: 50,
        }),
      }),
      replay: "safe",
      execute: async (args, api) =>
        json(
          await services.memories.stageConfirm(
            await stageKey(services, api.conversationId),
            api.callId,
            args.memoryIds,
          ),
        ),
    }),
  ];
}
