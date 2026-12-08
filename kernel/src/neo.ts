import { isConversationId } from "./pi-ids";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  type Conversation,
  type Wake,
  watchEvents,
} from "@earendil-works/pi-durable";
import {
  type AgentId,
  type AgentMessage,
  type AgentProfile,
  type AgentTopic,
  isAgentId,
  type QuestionAnswer,
} from "@neo/client";
import { AgentSelf } from "./agent/agents";
import { debugDump } from "./agent/debug";
import { stageUpload, sweepStaging } from "./agent/attachments";
import { Feed } from "./agent/feed";
import { type Live, startLive } from "./agent/live";
import { findQuestion } from "./agent/transcript";
import {
  MailboxError,
  type MailboxMessage,
  type SendInput,
} from "./agent/mailbox";
import { DREAM } from "./agent/schedules";
import { RECOVERY_MS, Waker } from "./agent/waker";
import { agentApi } from "./api";
import type { Address, AgentPorts } from "./host";
import type { AgentConfig, AgentInit } from "./links";
import { SetupError, StateError, storedState } from "./errors";
import { decodeNdjson, encodeNdjson, readPart, writePart } from "./move/bundle";
import { wipeDatabase } from "./move/snapshot";
import { getMeta, hasTable, migrateAgent, setMeta } from "./schema";
import { Changes } from "./services/changes";
import { ModelCatalog } from "./services/providers";

export const NEO_VERSION = "0.2.0";
export const IMPORT_MARKER = "host_import";

export type { InstanceState } from "./errors";
import type { InstanceState } from "./errors";

type Held = {
  state: Exclude<InstanceState, "empty">;
  agentId: AgentId;
  instance: string;
};
type Home = { state: "empty" } | Held;

const EMPTY: Home = { state: "empty" };

const QUIET_EVENTS = new Set(["snapshot", "agent_changed", "usage_changed"]);
const TRANSCRIPT_EVENTS = new Set([
  "message_end",
  "tool_execution_end",
  "run_end",
  "submission",
]);

const ALL_TOPICS: AgentTopic[] = [
  "status",
  "transcript",
  "queue",
  "schedules",
  "memory",
  "profile",
];

export class NeoAgent {
  readonly changes = new Changes<AgentTopic>();
  readonly now: () => number;
  readonly catalog = new ModelCatalog();
  private live: Live | undefined;
  private home: Home = EMPTY;
  private readonly waker: Waker;
  private readonly feed: Feed;
  private configured: string | undefined;
  private conversation_: Conversation | undefined;
  private config_: { value: AgentConfig; fresh: boolean } | undefined;
  private api?: ReturnType<typeof agentApi>;

  private constructor(readonly host: AgentPorts) {
    this.now = host.now ?? Date.now;
    if (host.test) this.catalog.addHostProvider(host.test.provider);
    this.waker = new Waker(host.alarm, (extra) => this.earliest(extra), this.now);
    this.feed = new Feed(
      () =>
        this.home.state === "empty"
          ? undefined
          : {
              link: host.coordinator(this.home.instance),
              agentId: this.home.agentId,
            },
      () => this.status(),
    );
    this.changes.subscribe((topics) => this.feed.changed(topics));
  }

  static async open(host: AgentPorts) {
    const agent = new NeoAgent(host);
    if (await hasTable(host.db, IMPORT_MARKER)) {
      await wipeDatabase(host.db);
      await host.blobs.clear();
    }
    if (await hasTable(host.db, "neo_meta")) {
      await migrateAgent(host.db);
      const state = storedState(await getMeta(host.db, "state"));
      const agentId = await getMeta(host.db, "agent_id");
      const instance = await getMeta(host.db, "instance");
      if (state !== "empty" && agentId && isAgentId(agentId) && instance)
        agent.home = { state, agentId, instance };
    }
    if (agent.home.state === "active") await agent.start();
    return agent;
  }

  get state() {
    return this.home.state;
  }

  get agentId() {
    return this.held().agentId;
  }

  get instance() {
    return this.held().instance;
  }

  private held() {
    if (this.home.state === "empty")
      throw new StateError("empty", "No such agent");
    return this.home;
  }

  services() {
    if (!this.live)
      throw new StateError(this.home.state, `The agent is ${this.home.state}`);
    return this.live;
  }

  fetch(request: Request) {
    this.api ??= agentApi(this);
    return this.api.fetch(request);
  }

  private link() {
    return this.host.coordinator(this.instance);
  }

  async claim(address: Address) {
    if (this.home.state !== "empty") return true;
    const init = await this.host
      .coordinator(address.instance)
      .init(address.agentId);
    if (!init) return false;
    await this.provision(init);
    return true;
  }

  async provision(init: AgentInit) {
    const { db } = this.host;
    if (this.home.state !== "empty") {
      if (this.home.agentId !== init.profile.id)
        throw new StateError(this.home.state, "This home holds another agent");
      await this.setInstance(this.home, init.instance);
      if (this.live) await this.live.self.setProfile(init.profile);
      return;
    }
    await migrateAgent(db);
    await setMeta(db, "agent_id", init.profile.id);
    await setMeta(db, "instance_id", init.instanceId);
    await setMeta(db, "instance", init.instance);
    await setMeta(db, "created_at", String(this.now()));
    await new AgentSelf(db).init(init.profile);
    await this.setState(
      { state: "active", agentId: init.profile.id, instance: init.instance },
      "active",
    );
    await this.start();
  }

  private async setInstance(home: Held, instance: string) {
    if (home.instance === instance) return;
    this.home = { ...home, instance };
    await setMeta(this.host.db, "instance", instance);
  }

  async profileChanged(profile: AgentProfile) {
    if (this.home.state === "empty" || this.home.agentId !== profile.id) return;
    await new AgentSelf(this.host.db).setProfile(profile);
    if (this.live) await this.live.self.setProfile(profile);
    this.changes.touch("profile", "status");
  }

  async config() {
    const cached = this.config_;
    if (cached?.fresh) return cached.value;
    let fresh: AgentConfig;
    try {
      fresh = await this.link().config();
    } catch (error) {
      if (cached) return cached.value;
      throw error;
    }
    this.config_ = { value: fresh, fresh: true };
    await this.catalog.rebuild(fresh.providers);
    if (cached && cached.value.timezone !== fresh.timezone && this.live) {
      await this.live.schedules.retime(fresh.timezone);
      await this.arm();
    }
    return fresh;
  }

  async configChanged(revision: number) {
    const cached = this.config_;
    if (cached && revision <= cached.value.revision) return;
    if (cached) cached.fresh = false;
    if (this.live) await this.config().catch(() => {});
  }

  async timezone() {
    return (await this.config()).timezone;
  }

  private async requireModel() {
    if (!(await this.config()).model)
      throw new SetupError("Add a model provider first (Settings → Providers)");
  }

  async status() {
    const live = this.live;
    if (!live) return undefined;
    return {
      working: !!(await live.mailbox.currentTurn()),
      queued: (await live.mailbox.queue()).length,
      paused: (await live.self.get()).paused,
      last: await live.mailbox.lastMessage(),
      at: this.now(),
    };
  }

  setWatched(on: boolean) {
    this.feed.watch(on);
  }

  async deliver(message: AgentMessage) {
    if (
      this.home.state === "empty" &&
      !(await this.claim({ instance: message.instance, agentId: message.to }))
    )
      throw new Error(`No agent ${message.to}`);
    if (this.home.state !== "active")
      throw new StateError(
        this.home.state,
        `${message.to} is not taking messages right now (${this.home.state})`,
      );
    await this.services().messaging.deliver(message);
  }

  async interrupt(
    address: Address,
    from: AgentId,
  ): Promise<{ stopped: boolean; cancelled: number }> {
    if (this.home.state === "empty") await this.claim(address);
    const live = this.services();
    await live.messaging.closeFrom(from);
    const fromThem = (m: MailboxMessage) =>
      m.source === "agent" && m.meta.from.id === from;
    let cancelled = 0;
    for (const m of await live.mailbox.queue())
      if (fromThem(m)) {
        await live.mailbox.cancel(m.id).catch(() => {});
        cancelled++;
      }
    const turn = await live.mailbox.currentTurn();
    const stopped =
      !!turn &&
      (await live.mailbox.turnMessages(turn.id)).some(fromThem) &&
      (await live.mailbox.stop());
    return { stopped, cancelled };
  }

  async isNew() {
    if (this.home.state === "empty") return true;
    if (this.home.state !== "active") return false;
    const used = await this.host.db.get(
      `SELECT 1 FROM neo_mailbox UNION ALL SELECT 1 FROM neo_memories UNION ALL SELECT 1 FROM vfs_nodes WHERE kind = 'file' LIMIT 1`,
    );
    return used === undefined;
  }

  async seal() {
    if (this.home.state === "sealed") return;
    if (this.home.state !== "active")
      throw new StateError(this.home.state, `The agent is ${this.home.state}`);
    await this.stop();
    await this.setState(this.home, "sealed");
    this.changes.touch("status");
  }

  async unseal() {
    if (this.home.state === "active") return;
    if (this.home.state !== "sealed")
      throw new StateError(this.home.state, "The agent is not sealed");
    await this.setState(this.home, "active");
    await this.start();
    this.changes.touch("status");
  }

  async markMoved() {
    if (this.home.state === "moved") return;
    if (this.home.state !== "sealed")
      throw new StateError(this.home.state, "Seal and export the agent first");
    await this.setState(this.home, "moved");
  }

  exportPart() {
    if (this.home.state !== "sealed" && this.home.state !== "moved")
      throw new StateError(
        this.home.state,
        "Seal the agent before exporting it",
      );
    return encodeNdjson(writePart(this.host.db, this.host.blobs));
  }

  async importPart(init: AgentInit, part: ReadableStream<Uint8Array>) {
    const { db, blobs } = this.host;
    await this.reset();
    await db.exec(`CREATE TABLE ${IMPORT_MARKER} (started_at INTEGER) STRICT`);
    try {
      await readPart(decodeNdjson(part)[Symbol.asyncIterator](), db, blobs);
      await migrateAgent(db);
      if ((await getMeta(db, "agent_id")) !== init.profile.id)
        throw new Error("The bundle's agent and its part disagree");
      await setMeta(db, "instance_id", init.instanceId);
      await setMeta(db, "instance", init.instance);
      await setMeta(db, "state", "active");
      await new AgentSelf(db).setProfile(init.profile);
      await db.exec(`DROP TABLE ${IMPORT_MARKER}`);
    } catch (error) {
      await this.reset();
      throw error;
    }
    this.home = {
      state: "active",
      agentId: init.profile.id,
      instance: init.instance,
    };
    await this.start();
    this.changes.touch(...ALL_TOPICS);
  }

  async destroy() {
    await this.reset();
    await this.host.alarm.set(undefined);
  }

  private async reset() {
    await this.stop();
    await wipeDatabase(this.host.db);
    await this.host.blobs.clear();
    this.home = EMPTY;
  }

  arm(extra?: Wake) {
    return this.waker.arm(extra);
  }

  private async earliest(extra?: Wake) {
    const live = this.live;
    if (!live) return undefined;
    const wake = live.harness.wake();
    const running = await live.mailbox.currentTurn();
    const times: number[] = [];
    if (wake.active || extra?.active || running)
      times.push(this.now() + RECOVERY_MS);
    if (wake.at !== undefined) times.push(wake.at);
    if (extra?.at !== undefined) times.push(extra.at);
    const scheduled = await live.schedules.next();
    if (scheduled !== undefined) times.push(scheduled);
    return times.length ? Math.max(Math.min(...times), this.now()) : undefined;
  }

  async wake() {
    const live = this.live;
    if (!live) return;
    await this.waker.wake(async () => {
      live.harness.resume();
      await this.fireSchedules(live);
      await sweepStaging(live.vfs, this.now()).catch(() => {});
    });
  }

  private async fireSchedules(live: Live) {
    for (let pass = 0; pass < 10; pass++) {
      const { runs, more } = await live.schedules.fire({
        send: (input) => this.send(input),
        dream: () => this.dream(),
        idle: async () =>
          !(await live.self.get()).paused &&
          !(await live.mailbox.currentTurn()) &&
          (await live.mailbox.queue()).length === 0,
        waiting: async (messageId) =>
          (await live.mailbox.message(messageId))?.status === "queued",
        timezone: () => this.timezone(),
      });
      if (runs.length > 0) this.changes.touch("schedules");
      if (!more) return;
    }
  }

  private async dream() {
    await this.requireModel();
    const outcome = await this.services().dreams.due();
    if (outcome === "started") {
      this.changes.touch("memory");
      await this.arm({ active: true });
    }
    return outcome;
  }

  async schedulesChanged() {
    await this.arm();
    this.changes.touch("schedules");
  }

  async conversation() {
    const live = this.services();
    this.conversation_ ??= await this.openConversation(live);
    const conversation = this.conversation_;
    const config = await this.config().catch(() => undefined);
    if (!config) return conversation;
    const key = JSON.stringify([config.model, config.thinking]);
    if (this.configured !== key) {
      await conversation.configure(
        {
          model: config.model ?? null,
          thinkingLevel: config.thinking ?? null,
          cwd: "/",
          extensions: { remove: [live.dreamExtension] },
        },
        BACKGROUND_CONTEXT,
      );
      this.configured = key;
    }
    return conversation;
  }

  private async openConversation(live: Live) {
    const { conversationId } = await live.self.get();
    const existing =
      conversationId !== null && isConversationId(conversationId)
        ? await live.harness.conversation(conversationId, BACKGROUND_CONTEXT)
        : undefined;
    if (existing) return existing;
    const root = await live.harness.root(BACKGROUND_CONTEXT);
    await live.self.setConversation(root.id);
    return root;
  }

  async send(input: SendInput) {
    const live = this.services();
    await this.requireModel();
    return live.mailbox.send(input);
  }

  async answer(answer: QuestionAnswer, clientId?: string) {
    const ask = await findQuestion(
      await this.conversation(),
      answer.questionId,
    );
    if (!ask) throw new MailboxError(`No question ${answer.questionId}`);
    const known = new Set(ask.questions.map((q) => q.id));
    const unknown = Object.keys(answer.answers).find((id) => !known.has(id));
    if (unknown)
      throw new MailboxError(`The question has no item "${unknown}"`);
    const answers = Object.fromEntries(
      Object.entries(answer.answers)
        .map(([id, value]) => [id, value.trim()] as const)
        .filter(([, value]) => value),
    );
    if (Object.keys(answers).length === 0)
      throw new MailboxError("The answer is empty");
    const lines = ask.questions.flatMap((q) =>
      answers[q.id] ? [`Q: ${q.question}`, `A: ${answers[q.id]}`] : [],
    );
    return this.send({
      source: "user",
      meta: { answer: { questionId: answer.questionId, answers } },
      text: [`Answer to your question ${answer.questionId}:`, ...lines].join(
        "\n",
      ),
      ...(clientId ? { clientId } : {}),
      steer: true,
    });
  }

  debugDump() {
    return debugDump(this);
  }

  upload(name: string, body: ReadableStream<Uint8Array>) {
    return stageUpload(this.services().vfs, name, body);
  }

  async pause() {
    await this.services().self.setPaused(true);
    this.changes.touch("status", "profile");
  }

  async resume() {
    await this.services().self.setPaused(false);
    this.changes.touch("status", "profile");
    await this.services().mailbox.drain();
  }

  async close() {
    await this.stop();
  }

  private async setState(home: Held, state: Held["state"]) {
    this.home = { ...home, state };
    await setMeta(this.host.db, "state", state);
  }

  private async start() {
    if (this.live) return;
    await this.config().catch(() => {});
    if (!this.config_) await this.catalog.rebuild([]);
    const live = await startLive(this);
    this.live = live;
    await this.watch(live);
    await live.mailbox.recover();
    await live.dreams.recover();
    const timezone = await this.timezone().catch(() => "UTC");
    await live.schedules.ensureSystem("dream", DREAM, timezone);
    live.harness.resume();
    await this.arm();
    this.changes.touch("status");
  }

  private async watch(live: Live) {
    const conversation = await this.conversation();
    const stream = await watchEvents(
      live.harness,
      conversation.id,
      BACKGROUND_CONTEXT,
    );
    stream.start(async (events) => {
      for (const event of events) {
        if (QUIET_EVENTS.has(event.type)) continue;
        this.feed.push(event);
        if (TRANSCRIPT_EVENTS.has(event.type)) this.changes.touch("transcript");
      }
    });
    live.watches.push(stream);
  }

  private async stop() {
    const live = this.live;
    if (!live) return;
    this.live = undefined;
    this.conversation_ = undefined;
    this.configured = undefined;
    live.mailbox.close();
    live.dreams.close();
    for (const watch of live.watches) await watch.stop().catch(() => {});
    await live.harness.close(BACKGROUND_CONTEXT).catch(() => {});
    await this.waker.disarm().catch(() => {});
  }
}

export { SetupError, StateError } from "./errors";
