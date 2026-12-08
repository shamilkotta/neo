import type { MailboxMessage, TimelineEvent } from "@neo/client";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

export type Group =
  | "input"
  | "turn"
  | "model"
  | "tool"
  | "schedule"
  | "dream"
  | "memory"
  | "agents";

export const GROUPS: { id: Group; label: string; color: string }[] = [
  { id: "input", label: "Inputs", color: "oklch(0.7 0.14 250)" },
  { id: "turn", label: "Turns", color: "oklch(0.72 0.02 260)" },
  { id: "model", label: "Model", color: "oklch(0.7 0.15 300)" },
  { id: "tool", label: "Tools", color: "oklch(0.74 0.14 70)" },
  { id: "schedule", label: "Schedules", color: "oklch(0.72 0.13 160)" },
  { id: "dream", label: "Dreams", color: "oklch(0.7 0.12 200)" },
  { id: "memory", label: "Memory", color: "oklch(0.72 0.12 120)" },
  { id: "agents", label: "Agents", color: "oklch(0.7 0.15 20)" },
];

export const groupColor = (group: Group) =>
  GROUPS.find((g) => g.id === group)?.color ?? "currentColor";

const Text = Type.Object({ type: Type.Literal("text"), text: Type.String() });
const Thinking = Type.Object({
  type: Type.Literal("thinking"),
  thinking: Type.String(),
});
const ToolCall = Type.Object({
  type: Type.Literal("toolCall"),
  id: Type.String(),
  name: Type.String(),
  arguments: Type.Unknown(),
});
const Part = Type.Union([
  Text,
  Thinking,
  ToolCall,
  Type.Object({ type: Type.String() }),
]);
const Usage = Type.Object({
  input: Type.Number(),
  output: Type.Number(),
  cacheRead: Type.Optional(Type.Number()),
  cacheWrite: Type.Optional(Type.Number()),
  cost: Type.Optional(Type.Object({ total: Type.Number() })),
});

const UserMessage = Type.Object({
  role: Type.Literal("user"),
  content: Type.Union([Type.String(), Type.Array(Part)]),
});
const AssistantMessage = Type.Object({
  role: Type.Literal("assistant"),
  content: Type.Array(Part),
  model: Type.Optional(Type.String()),
  provider: Type.Optional(Type.String()),
  usage: Type.Optional(Usage),
  stopReason: Type.Optional(Type.String()),
  errorMessage: Type.Optional(Type.String()),
  durationMs: Type.Optional(Type.Number()),
});
const ToolResult = Type.Object({
  role: Type.Literal("toolResult"),
  toolCallId: Type.String(),
  toolName: Type.String(),
  content: Type.Array(Part),
  isError: Type.Boolean(),
});

export type Part = Static<typeof Part>;
export type Usage = Static<typeof Usage>;

export type Detail =
  | { kind: "text"; label?: string; text: string; tone?: "error" | "muted" }
  | { kind: "parts"; parts: Part[] }
  | { kind: "usage"; usage: Usage; model?: string; durationMs?: number };

export interface Described {
  group: Group;
  title: string;
  summary: string;
  tone?: "error" | "warn" | "muted";
  details: Detail[];
}

const oneLine = (text: string, max = 160) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

const partsText = (parts: Part[]) =>
  parts.map((p) => (Value.Check(Text, p) ? p.text : `[${p.type}]`)).join("");

export function origin(message: MailboxMessage) {
  switch (message.source) {
    case "user":
      return message.meta?.answer ? "person (answer)" : "person";
    case "schedule":
      return `schedule`;
    case "agent":
      return `agent ${message.meta.from.name}`;
    case "system":
      return "system";
    default: {
      const exhaustive: never = message;
      return String(exhaustive);
    }
  }
}

function describeEntry(
  event: Extract<TimelineEvent, { kind: "entry" }>,
): Described[] {
  const out: Described[] = [];
  for (const message of event.messages) {
    if (Value.Check(AssistantMessage, message)) {
      const calls = message.content.filter((p) => Value.Check(ToolCall, p));
      const text = partsText(message.content.filter((p) => p.type === "text"));
      out.push({
        group: "model",
        title: message.errorMessage ? "Model error" : "Model reply",
        summary:
          oneLine(text) ||
          (calls.length
            ? `calls ${calls.map((c) => (Value.Check(ToolCall, c) ? c.name : "")).join(", ")}`
            : (message.stopReason ?? "")),
        ...(message.errorMessage ? { tone: "error" as const } : {}),
        details: [
          { kind: "parts", parts: message.content },
          ...(message.errorMessage
            ? [
                {
                  kind: "text" as const,
                  label: "Error",
                  text: message.errorMessage,
                  tone: "error" as const,
                },
              ]
            : []),
          ...(message.usage
            ? [
                {
                  kind: "usage" as const,
                  usage: message.usage,
                  ...(message.model
                    ? {
                        model: `${message.provider ? `${message.provider}/` : ""}${message.model}`,
                      }
                    : {}),
                  ...(message.durationMs !== undefined
                    ? { durationMs: message.durationMs }
                    : {}),
                },
              ]
            : []),
        ],
      });
    } else if (Value.Check(ToolResult, message)) {
      out.push({
        group: "tool",
        title: `Tool ${message.toolName}`,
        summary: oneLine(partsText(message.content)),
        ...(message.isError ? { tone: "error" as const } : {}),
        details: [{ kind: "parts", parts: message.content }],
      });
    } else if (Value.Check(UserMessage, message)) {
      const text =
        typeof message.content === "string"
          ? message.content
          : partsText(message.content);
      out.push({
        group: "model",
        title:
          event.entryKind === "neo.input"
            ? "Prompt sent to model"
            : "Model input",
        summary: oneLine(text),
        details: [
          typeof message.content === "string"
            ? { kind: "text", text: message.content }
            : { kind: "parts", parts: message.content },
        ],
      });
    }
  }
  if (out.length === 0)
    out.push({
      group: "model",
      title: event.entryKind,
      summary: "",
      tone: "muted",
      details: [],
    });
  return out;
}

export function describe(event: TimelineEvent): Described[] {
  switch (event.kind) {
    case "message": {
      const m = event.message;
      return [
        {
          group: "input",
          title: `Message from ${origin(m)}`,
          summary: oneLine(m.text),
          ...(m.status === "cancelled" || m.status === "failed"
            ? { tone: m.status === "failed" ? "error" : "muted" }
            : {}),
          details: [
            { kind: "text", text: m.text },
            ...(m.error
              ? [
                  {
                    kind: "text" as const,
                    label: "Error",
                    text: m.error,
                    tone: "error" as const,
                  },
                ]
              : []),
          ],
        },
      ];
    }
    case "schedule_run":
      return [
        {
          group: "schedule",
          title: `Schedule ${event.status}`,
          summary: [event.scheduleName ?? event.scheduleId, event.reason]
            .filter(Boolean)
            .join(" · "),
          ...(event.status === "failed" ? { tone: "error" as const } : {}),
          details: [],
        },
      ];
    case "turn_started":
      return [
        {
          group: "turn",
          title: event.turn.quiet ? "Quiet turn started" : "Turn started",
          summary: `${event.messageIds.length} message${event.messageIds.length === 1 ? "" : "s"}`,
          details: [],
        },
      ];
    case "turn_ended":
      return [
        {
          group: "turn",
          title: `Turn ${event.turn.status}`,
          summary: oneLine(event.turn.error ?? event.turn.answer ?? ""),
          ...(event.turn.status === "failed"
            ? { tone: "error" as const }
            : event.turn.status === "interrupted"
              ? { tone: "warn" as const }
              : {}),
          details: [
            ...(event.turn.answer
              ? [
                  {
                    kind: "text" as const,
                    label: "Answer",
                    text: event.turn.answer,
                  },
                ]
              : []),
            ...(event.turn.error
              ? [
                  {
                    kind: "text" as const,
                    label: "Error",
                    text: event.turn.error,
                    tone: "error" as const,
                  },
                ]
              : []),
          ],
        },
      ];
    case "entry":
      return describeEntry(event);
    case "dream_started":
      return [
        { group: "dream", title: "Dream started", summary: "", details: [] },
      ];
    case "dream_ended": {
      const d = event.dream;
      return [
        {
          group: "dream",
          title: `Dream ${d.status}`,
          summary: oneLine(
            d.status === "completed"
              ? `${d.applied} applied · ${d.report}`
              : d.status === "failed"
                ? d.error
                : "",
          ),
          ...(d.status === "failed" ? { tone: "error" as const } : {}),
          details:
            d.status === "completed"
              ? [{ kind: "text", label: "Report", text: d.report }]
              : d.status === "failed"
                ? [{ kind: "text", text: d.error, tone: "error" }]
                : [],
        },
      ];
    }
    case "sent":
      return [
        {
          group: "agents",
          title: "Sent to agents",
          summary: `${JSON.stringify(event.recipients)}${event.expectsReply ? " · expects reply" : ""}`,
          details: [],
        },
      ];
    case "reply":
      return [
        {
          group: "agents",
          title: `Reply from ${event.from.name}`,
          summary: oneLine(event.text),
          details: [{ kind: "text", text: event.text }],
        },
      ];
    case "memory":
      return [
        {
          group: "memory",
          title: `Memory ${event.change}`,
          summary: oneLine(event.memory.text),
          details: [{ kind: "text", text: event.memory.text }],
        },
      ];
    default: {
      const exhaustive: never = event;
      return exhaustive;
    }
  }
}

export function turnOf(event: TimelineEvent) {
  switch (event.kind) {
    case "turn_started":
    case "turn_ended":
      return event.turn.id;
    case "entry":
      return event.turnId;
    case "message":
      return event.message.turnId;
    default:
      return null;
  }
}
