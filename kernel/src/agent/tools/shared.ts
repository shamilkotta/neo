import type { Conversation } from "@earendil-works/pi-durable";
import type { History } from "../../services/history";
import type { Memories } from "../../services/memory";
import type { Vfs } from "../../vfs/vfs";
import { dreamKey, type Dreams } from "../dreams";
import type { Mailbox } from "../mailbox";
import type { Schedules } from "../schedules";

export interface ToolServices {
  memories: Memories;
  dreams: Dreams;
  history: History;
  mailbox: Mailbox;
  schedules: Schedules;
  changed(): Promise<void>;
  timezone(): Promise<string>;
  conversation(): Promise<Conversation>;
  vfs: Vfs;
  now: () => number;
}

export const text = (value: string) => ({
  output: [{ type: "text" as const, text: value }],
});
export const json = (value: unknown) => text(JSON.stringify(value, null, 2));

export class ToolRefusal extends Error {}
export function refuse(message: string): never {
  throw new ToolRefusal(message);
}

export async function stageKey(services: ToolServices, conversationId: number) {
  const dream = await services.dreams.byConversation(conversationId);
  if (dream) return dreamKey(dream);
  const turn = await services.mailbox.currentTurn();
  return turn
    ? turn.id
    : refuse("Memories change only in a turn that answers a message.");
}
