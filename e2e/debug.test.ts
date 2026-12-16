import { afterEach, beforeEach, expect, test } from "bun:test";
import { agentId, NeoClient, type TimelineEvent } from "@neo/client";
import { idle, type Instance, instance, OneSchedule, Queued } from "./harness";

let neo: Instance;
beforeEach(async () => {
  neo = await instance();
});
afterEach(async () => {
  await neo.close();
});

const script = (steps: unknown[]) =>
  neo.act("POST", "/test/script", { steps, append: false });

test("a developer sees the agent's whole timeline, every source in order, page by page", async () => {
  await script([{ step: 1 }, { text: "hello back" }]);
  await neo.call("POST", "/messages", Queued, { text: "hi" });
  await idle(neo);

  const { schedule } = await neo.call("POST", "/test/schedules", OneSchedule, {
    prompt: "check the oven",
    everyMinutes: 60,
  });
  await script([{ text: "oven is fine" }]);
  await neo.act("POST", `/test/schedules/${schedule.id}/due`);
  await neo.act("POST", "/test/wake");
  await idle(neo);

  const agent = neo.client().agent(agentId("neo"));
  const newestFirst: TimelineEvent[] = [];
  let page = await agent.debugEvents({ limit: 3 });
  newestFirst.push(...page.events);
  while (page.next) {
    page = await agent.debugEvents({ before: page.next, limit: 3 });
    newestFirst.push(...page.events);
  }
  const events = newestFirst.toReversed();
  const story = events.flatMap((e) => {
    switch (e.kind) {
      case "message":
        return [`message:${e.message.source}`];
      case "schedule_run":
        return [`schedule:${e.status}`];
      case "turn_started":
      case "turn_ended":
        return [e.kind];
      case "entry":
        return e.messages.length ? [`entry:${e.entryKind}`] : [];
      default:
        return [];
    }
  });
  const first = story.indexOf("message:user");
  const fired = story.indexOf("schedule:sent");
  expect(first).toBeGreaterThanOrEqual(0);
  expect(fired).toBeGreaterThan(first);
  expect(story.slice(first, fired)).toContain("turn_ended");
  expect(story.slice(fired)).toEqual(
    expect.arrayContaining(["message:schedule", "turn_started", "turn_ended"]),
  );
  const ats = events.map((e) => e.at);
  expect(ats).toEqual(ats.toSorted((a, b) => a - b));
  expect(new Set(events.map((e) => JSON.stringify(e))).size).toBe(
    events.length,
  );
  const overview = await agent.debugOverview();
  expect(overview.tools.length).toBeGreaterThan(0);
  const tools = events.filter(
    (e) =>
      e.kind === "entry" &&
      JSON.stringify(e.messages).includes('"role":"toolResult"'),
  );
  expect(tools.length).toBeGreaterThan(0);

  const stranger = new NeoClient({
    url: neo.url(),
    token: "wrong",
    fetch: neo.fetch,
  });
  await expect(stranger.agent(agentId("neo")).debugEvents()).rejects.toThrow(
    /Unauthorized/,
  );
});
