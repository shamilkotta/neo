import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  type AgentEventStream,
  type Conversation,
  createRegistry,
  defineExtension,
  type Extension,
  Harness,
  section,
  type Wake,
} from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import {
  createBashTool,
  createEditTool,
  createReadTool,
  createWriteTool,
} from "@earendil-works/pi-durable/tools";
import type { AgentId, AgentTopic } from "@neo/client";
import { toBase64 } from "../crypto";
import { errorText } from "../errors";
import type { AgentPorts } from "../host";
import type { AgentConfig } from "../links";
import type { Changes } from "../services/changes";
import { History } from "../services/history";
import { Memories } from "../services/memory";
import type { ModelCatalog } from "../services/providers";
import type { SqliteDatabase } from "../sql";
import { VfsShell } from "../vfs/bash";
import { VfsExecutionEnv } from "../vfs/env";
import { mount, remoteVfs, SHARED_ROOT } from "../vfs/mount";
import { joinPath, readOnly, Vfs, WHOLE_READ_MAX } from "../vfs/vfs";
import { AgentSelf } from "./agents";
import { ATTACHMENTS_ROOT, inlineCheck, placeUploads } from "./attachments";
import { Dreams } from "./dreams";
import { Mailbox } from "./mailbox";
import { Messaging } from "./messaging";
import { promptSections } from "./prompt";
import { Schedules } from "./schedules";
import { askTools } from "./tools/ask";
import { fileTools } from "./tools/files";
import { historyTools } from "./tools/history";
import { dreamTools, memoryTools } from "./tools/memory";
import { scheduleTools } from "./tools/schedules";
import type { ToolServices } from "./tools/shared";
import { teamTools } from "./tools/team";
import { wikiHealth } from "./wiki";

const PI_PREFIX = "pi_";

interface AgentRuntime {
  readonly host: AgentPorts;
  readonly now: () => number;
  readonly changes: Changes<AgentTopic>;
  readonly catalog: ModelCatalog;
  readonly agentId: AgentId;
  readonly instance: string;
  config(): Promise<AgentConfig>;
  timezone(): Promise<string>;
  conversation(): Promise<Conversation>;
  arm(extra?: Wake): Promise<void>;
  schedulesChanged(): Promise<void>;
}

export type Live = Awaited<ReturnType<typeof startLive>>;

export async function startLive(agent: AgentRuntime) {
  const { host, now } = agent;
  const { db } = host;
  const link = () => host.coordinator(agent.instance);
  const vfs = await Vfs.open(db, host.blobs, now);
  const withShared = mount(
    vfs,
    SHARED_ROOT,
    remoteVfs(
      (request) => link().shared(request),
      (path) => link().sharedStream(path),
    ),
  );
  const agentVfs = readOnly(withShared, [ATTACHMENTS_ROOT]);
  const shell = new VfsShell(agentVfs);
  const self = new AgentSelf(db);
  const memories = new Memories(db, now);
  const schedules = new Schedules(db, now);
  const history = new History(db);
  const storage = await SqliteStorage.open(unclosable(db), {
    prefix: PI_PREFIX,
  });
  const registry = createRegistry();
  const harness = await Harness.open(
    storage,
    {
      models: () => agent.catalog.models(),
      registry,
      env: ({ cwd }) =>
        new VfsExecutionEnv(
          agentVfs,
          cwd ?? "/",
          `neo-vfs:${agent.agentId}`,
          shell,
        ),
      identity: { attribution: { name: "neo", url: "https://github.com/" } },
      settings: {
        compaction: { enabled: true },
        afterFailedRun: "continue",
        retry: { maxRetries: 3 },
      },
      onWake: (wake) => void agent.arm(wake).catch(() => {}),
      onReport: (error, info) => {
        if (info.type !== "listener_error")
          console.error(info.type, errorText(error));
      },
      ...(host.now ? { now: host.now } : {}),
    },
    BACKGROUND_CONTEXT,
  );
  const mailbox: Mailbox = new Mailbox(
    db,
    harness,
    agent.changes,
    {
      conversation: () => agent.conversation(),
      beforeWork: () => agent.arm({ active: true }),
      settle: async (tx, turnId, completed) => {
        if ((await memories.finish(tx, turnId, completed)) > 0)
          agent.changes.touch("memory");
      },
      turnSettled: async (turn, messages) => {
        await messaging.turnSettled(turn, messages).catch(() => {});
        await history.sync(await agent.conversation()).catch(() => {});
        await agent.arm();
      },
      cancelled: (messageId) => messaging.cancelled(messageId).catch(() => {}),
      paused: async () => (await self.get()).paused,
      timezone: () => agent.timezone(),
      place: (files) => placeUploads(vfs, files),
      checkImages: async (attachments) => {
        const model = (await agent.config()).model;
        const vision = model ? agent.catalog.vision(model) : true;
        const inline = new Set<string>();
        const notes = new Map<string, string>();
        for (const a of attachments) {
          const check = await inlineCheck(vfs, a, vision).catch(() => ({
            inline: false as const,
            note: "not shown: it could not be read",
          }));
          if (check.inline) inline.add(a.path);
          else if (check.note) notes.set(a.path, check.note);
        }
        return { inline, notes };
      },
      readImage: async (path, mimeType) => ({
        type: "image",
        data: toBase64(await vfs.readFile(path)),
        mimeType,
      }),
    },
    now,
  );
  const me = async () => ({
    id: agent.agentId,
    name: (await self.get()).profile.name,
    instance: agent.instance,
  });
  const messaging = new Messaging(
    db,
    mailbox,
    me,
    (instance) => host.peers(instance),
    now,
  );
  const dreams: Dreams = new Dreams(
    db,
    {
      harness,
      history,
      memories,
      mainConversation: () => agent.conversation(),
      agent: async () => {
        const config = await agent.config();
        return {
          model: config.model ?? null,
          thinkingLevel: config.thinking ?? null,
          cwd: "/",
          extensions: [files, memoryExtension, dreamExtension],
        };
      },
      health: () => wikiHealth(vfs),
      settled: async () => {
        agent.changes.touch("memory");
        await agent.arm();
      },
    },
    now,
  );

  const services: ToolServices = {
    memories,
    dreams,
    history,
    mailbox,
    schedules,
    changed: () => agent.schedulesChanged(),
    timezone: () => agent.timezone(),
    conversation: () => agent.conversation(),
    vfs: withShared,
    now,
  };
  const files = defineExtension({
    name: "files",
    tools: [
      createReadTool(),
      createWriteTool(),
      sizedEdit(createEditTool(), withShared),
      createBashTool(),
    ],
  });
  const memoryExtension = defineExtension({
    name: "memory",
    tools: [...memoryTools(services), ...historyTools(services)],
  });
  const schedulingTools = scheduleTools(services);
  const dreamExtension: Extension = defineExtension({
    name: "dream",
    sections: [
      section("dreaming", async () => {
        const { profile } = await self.get();
        return `You are ${profile.name}, a persistent personal agent, in your dreaming pass: offline memory consolidation between conversations. The person's timezone is ${await agent.timezone().catch(() => "UTC")}. Work only on your memory, your wiki and missing schedules; you cannot message anyone. History is the ground truth: never record what it does not support.`;
      }),
    ],
    tools: [
      ...dreamTools(services),
      schedulingTools.list,
      schedulingTools.create,
    ],
  });
  registry.install(files);
  registry.install(memoryExtension);
  registry.install(dreamExtension);
  registry.install(
    defineExtension({
      name: "neo",
      sections: promptSections({
        self,
        memories,
        vfs: agentVfs,
        timezone: () => agent.timezone(),
      }),
      tools: [
        ...Object.values(schedulingTools),
        ...fileTools(services),
        ...askTools(services),
        ...teamTools({
          me,
          agents: () => link().agents(),
          create: async (input, idempotencyKey) =>
            link().createAgent(input, { by: agent.agentId, idempotencyKey }),
          updateSelf: (change) => link().updateProfile(agent.agentId, change),
          messaging: () => messaging,
          interrupt: (agentId) =>
            host
              .peers(agent.instance)
              .get(agentId)
              .interrupt(agent.instance, agentId, agent.agentId),
        }),
      ],
    }),
  );
  if (host.test) registry.install(host.test.extension);

  return {
    harness,
    vfs,
    computer: withShared,
    self,
    memories,
    dreams,
    history,
    mailbox,
    messaging,
    schedules,
    dreamExtension,
    watches: new Array<AgentEventStream>(),
  };
}

function unclosable(db: SqliteDatabase): SqliteDatabase {
  return {
    exec: (sql) => db.exec(sql),
    run: (sql, ...p) => db.run(sql, ...p),
    get: (sql, ...p) => db.get(sql, ...p),
    all: (sql, ...p) => db.all(sql, ...p),
    transaction: (cb) => db.transaction(cb),
    close: async () => {},
  };
}

type EditTool = ReturnType<typeof createEditTool>;

function sizedEdit(edit: EditTool, vfs: Vfs): EditTool {
  return {
    ...edit,
    execute: async (args, api, context) => {
      const path = joinPath(api.env?.cwd ?? "/", args.path);
      const stat = await vfs.stat(path).catch(() => undefined);
      if (stat && stat.kind === "file" && stat.size > WHOLE_READ_MAX)
        throw new Error(
          `${path} is ${(stat.size / 1024 / 1024).toFixed(1)} MB; edit reads whole files and is limited to ${WHOLE_READ_MAX / 1024 / 1024} MB. Read it in parts with read (offset and limit), and write a new file instead.`,
        );
      return edit.execute(args, api, context);
    },
  };
}
