import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
  Conversation,
  EntryQuery,
  EntryRecord,
} from "@earendil-works/pi-durable";
import { ASK_TOOL, askDetails } from "./tools/ask";
import { INPUT_ENTRY, InputEntryData, type Mailbox } from "./mailbox";
import { Attachment, parse, type TranscriptItem } from "@neo/client";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { isEntryId } from "../pi-ids";
export type { TranscriptItem } from "@neo/client";

const OUTPUT_LIMIT = 4_000;
const PAGE = 200;
const context = BACKGROUND_CONTEXT;

type Bounds = Pick<EntryQuery, "minEntryId" | "maxEntryId">;

async function* newestFirst(conversation: Conversation, bounds: Bounds) {
  let cursor: Parameters<Conversation["entries"]>[2];
  for (;;) {
    const page = await conversation.entries(
      { order: "descending", ...bounds },
      PAGE,
      cursor,
      context,
    );
    yield* page.items;
    if (!page.next || page.items.length === 0) return;
    cursor = page.next;
  }
}

function bound(id: number | undefined) {
  return id !== undefined && isEntryId(id) ? id : undefined;
}

function windowOf(options: {
  before?: number;
  from?: number;
}): Bounds | undefined {
  const min = bound(options.from);
  const lower = min === undefined ? {} : { minEntryId: min };
  if (options.before === undefined) return lower;
  const max = bound(options.before - 1);
  return max === undefined ? undefined : { ...lower, maxEntryId: max };
}

async function turnBefore(conversation: Conversation, entryId: number) {
  const max = bound(entryId - 1);
  if (max === undefined) return null;
  for await (const entry of newestFirst(conversation, { maxEntryId: max }))
    if (entry.kind === INPUT_ENTRY)
      return parse(InputEntryData, entry.data).turnId;
  return null;
}

export async function readTranscript(
  conversation: Conversation,
  mailbox: Mailbox,
  options: { before?: number; from?: number; limit?: number } = {},
) {
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
  let page = await readPage(conversation, mailbox, { ...options, limit });
  let { items, turns } = page;
  while (items.length < limit && page.before !== null) {
    page = await readPage(conversation, mailbox, {
      ...options,
      before: page.before,
      limit,
    });
    items = [...page.items, ...items];
    turns = { ...page.turns, ...turns };
  }
  return {
    items,
    turns,
    before: page.before,
    waiting: options.before === undefined ? await mailbox.waiting() : [],
  };
}

async function readPage(
  conversation: Conversation,
  mailbox: Mailbox,
  options: { before?: number; from?: number; limit: number },
) {
  const { limit } = options;
  const entries: EntryRecord[] = [];
  let more = false;
  const window = windowOf(options);
  if (window)
    for await (const entry of newestFirst(conversation, window)) {
      if (entries.length === limit) {
        more = true;
        break;
      }
      entries.push(entry);
    }
  entries.reverse();
  const first = entries[0];
  const items: TranscriptItem[] = [];
  let turnId =
    first && first.kind !== INPUT_ENTRY
      ? await turnBefore(conversation, first.id)
      : null;
  for (const entry of entries) {
    const entryId: number = entry.id;
    if (entry.kind === INPUT_ENTRY) {
      const data = parse(InputEntryData, entry.data);
      turnId = data.turnId;
      items.push({
        type: "input",
        entryId,
        turnId: data.turnId,
        steered: data.steered,
        messages: data.messages,
      });
      continue;
    }
    const message = entry.model?.[0];
    if (entry.kind === "pi.compaction")
      items.push({ type: "compaction", entryId, turnId });
    else if (entry.kind === "pi.reset")
      items.push({ type: "reset", entryId, turnId });
    else if (message?.role === "assistant") {
      const parts = message.content;
      items.push({
        type: "assistant",
        entryId,
        turnId,
        text: parts.map((p) => (p.type === "text" ? p.text : "")).join(""),
        thinking: parts.some((p) => p.type === "thinking"),
        toolCalls: parts.flatMap((p) =>
          p.type === "toolCall"
            ? [{ id: p.id, name: p.name, args: p.arguments }]
            : [],
        ),
        stopReason: message.stopReason ?? null,
        error: message.errorMessage ?? null,
      });
    } else if (message?.role === "toolResult") {
      const output = message.content
        .map((p) => (p.type === "text" ? p.text : `[${p.type}]`))
        .join("");
      const file =
        message.toolName === "send_file" && !message.isError
          ? sentFile(message.details)
          : undefined;
      const ask =
        message.toolName === ASK_TOOL && !message.isError
          ? askDetails(message.details)
          : undefined;
      items.push({
        type: "tool",
        entryId,
        turnId,
        toolCallId: message.toolCallId,
        name: message.toolName,
        output:
          output.length > OUTPUT_LIMIT
            ? `${output.slice(0, OUTPUT_LIMIT)}…`
            : output,
        isError: message.isError,
        ...(file ? { file } : {}),
        ...(ask ? { ask: { ...ask, answer: null } } : {}),
      });
    }
  }
  const answers = await mailbox.answers(
    items.flatMap((i) =>
      i.type === "tool" && i.ask ? [i.ask.questionId] : [],
    ),
  );
  for (const item of items) {
    if (item.type !== "tool" || !item.ask) continue;
    const answer = answers.get(item.ask.questionId);
    if (answer?.source === "user" && answer.meta)
      item.ask.answer = {
        messageId: answer.id,
        answers: answer.meta.answer.answers,
        at: answer.createdAt,
      };
  }
  const ids = [
    ...new Set(items.map((i) => i.turnId).filter((t): t is string => !!t)),
  ];
  const turns = await mailbox.turnStates(ids);
  const quiet = new Set(
    [...turns.values()].filter((t) => t.quiet).map((t) => t.id),
  );
  return {
    items: items.filter((i) => !i.turnId || !quiet.has(i.turnId)),
    turns: Object.fromEntries(turns),
    before: more ? (entries[0]?.id ?? null) : null,
  };
}

const SentFile = Type.Object({
  file: Type.Intersect([
    Attachment,
    Type.Object({ caption: Type.Union([Type.String(), Type.Null()]) }),
  ]),
});

function sentFile(details: unknown) {
  return Value.Check(SentFile, details) ? details.file : undefined;
}

export async function findQuestion(
  conversation: Conversation,
  questionId: string,
) {
  for await (const entry of newestFirst(conversation, {})) {
    const message = entry.model?.[0];
    if (message?.role !== "toolResult" || message.toolName !== ASK_TOOL)
      continue;
    const ask = askDetails(message.details);
    if (ask?.questionId === questionId) return ask;
  }
  return undefined;
}
