import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
  AgentChange,
  Conversation,
  Harness,
  SubmissionId,
  SubmissionRecord,
} from "@earendil-works/pi-durable";
import { ulid } from "../ids";
import { isConversationId, isSubmissionId } from "../pi-ids";
import type { History } from "../services/history";
import {
  ESSENTIAL_BUDGET_BYTES,
  MEMORY_LIMIT,
  type Memories,
  type Memory,
} from "../services/memory";
import type { SqliteDatabase, SqliteExecutor } from "../sql";
import { textOf } from "./mailbox";
import { WIKI_INDEX, WIKI_ROOT, type WikiHealth } from "./wiki";
interface DreamFields {
  id: string;
  fromMessageId: number | null;
  toMessageId: number | null;
  startedAt: number;
}

export type Dream =
  | ({ status: "running" } & DreamFields)
  | ({
      status: "completed";
      report: string;
      applied: number;
      endedAt: number;
    } & DreamFields)
  | ({ status: "failed"; error: string; endedAt: number } & DreamFields);

export const DREAMS_SCHEMA = async (tx: SqliteExecutor) => {
  await tx.exec(`CREATE TABLE neo_dreams (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
    conversation_id INTEGER NOT NULL,
    submission_id INTEGER,
    from_message_id INTEGER,
    to_message_id INTEGER,
    report TEXT,
    error TEXT,
    applied INTEGER NOT NULL DEFAULT 0,
    started_at INTEGER NOT NULL,
    ended_at INTEGER
  ) STRICT`);
  await tx.exec(
    `CREATE UNIQUE INDEX neo_dreams_one_running ON neo_dreams (status) WHERE status = 'running'`,
  );
};

const REVIEW_BATCH = 40;
const context = BACKGROUND_CONTEXT;

interface Row {
  id: string;
  status: Dream["status"];
  conversation_id: number;
  submission_id: number | null;
  from_message_id: number | null;
  to_message_id: number | null;
  report: string | null;
  error: string | null;
  applied: number;
  started_at: number;
  ended_at: number | null;
}

export interface DreamPorts {
  harness: Harness;
  history: History;
  memories: Memories;
  mainConversation(): Promise<Conversation>;
  agent(): Promise<AgentChange>;
  health(): Promise<WikiHealth>;
  settled(dream: Dream): Promise<void>;
}

export const dreamKey = (id: string) => `dream:${id}`;

export class Dreams {
  private readonly tracking = new Set<string>();
  private closed = false;

  constructor(
    private readonly db: SqliteDatabase,
    private readonly ports: DreamPorts,
    private readonly now: () => number,
  ) {}

  async running() {
    const row = await this.db.get<Row>(
      `SELECT * FROM neo_dreams WHERE status = 'running'`,
    );
    return row ? toDream(row) : undefined;
  }

  async byConversation(conversationId: number) {
    const row = await this.db.get<{ id: string }>(
      `SELECT id FROM neo_dreams WHERE conversation_id = ? AND status = 'running'`,
      conversationId,
    );
    return row?.id;
  }

  async due(): Promise<
    { started: Dream } | { running: Dream } | { skipped: "nothing_new" }
  > {
    const running = await this.running();
    if (running) return { running };
    const scope = await this.scope();
    const nothingNew =
      (scope.to === null || (scope.from !== null && scope.to <= scope.from)) &&
      scope.health.dangling.length === 0 &&
      scope.health.bytes <= scope.health.budget;
    if (nothingNew) return { skipped: "nothing_new" };
    return this.begin(scope);
  }

  private async scope() {
    await this.ports.history.sync(await this.ports.mainConversation());
    const last = await this.db.get<{ to: number | null }>(
      `SELECT to_message_id AS "to" FROM neo_dreams WHERE status = 'completed' ORDER BY id DESC LIMIT 1`,
    );
    return {
      from: last?.to ?? null,
      to: await this.ports.history.latest(),
      health: await this.ports.health(),
    };
  }

  private async begin({
    from,
    to,
    health,
  }: Awaited<ReturnType<Dreams["scope"]>>) {
    const id = ulid(this.now());
    const conversation = await this.ports.harness.createConversation(
      { ownership: { kind: "ownerless" }, agent: await this.ports.agent() },
      context,
    );
    const brief = await this.brief({ from, to, health });
    await this.db.run(
      `INSERT INTO neo_dreams (id, status, conversation_id, from_message_id, to_message_id, started_at)
       VALUES (?, 'running', ?, ?, ?, ?)`,
      id,
      conversation.id,
      from,
      to,
      this.now(),
    );
    const submission = await conversation.submit(
      { type: "input", content: brief, requestId: dreamKey(id) },
      context,
    );
    await this.db.run(
      `UPDATE neo_dreams SET submission_id = ? WHERE id = ?`,
      submission.id,
      id,
    );
    this.follow(id, submission.id);
    const started = await this.get(id);
    if (!started) throw new Error(`dream ${id} vanished`);
    return { started };
  }

  async recover() {
    const rows = await this.db.all<Row>(
      `SELECT * FROM neo_dreams WHERE status = 'running'`,
    );
    for (const row of rows) {
      if (row.submission_id !== null && isSubmissionId(row.submission_id))
        this.follow(row.id, row.submission_id);
      else await this.settle(row.id, undefined);
    }
  }

  close() {
    this.closed = true;
  }

  private async get(id: string) {
    const row = await this.db.get<Row>(
      `SELECT * FROM neo_dreams WHERE id = ?`,
      id,
    );
    return row ? toDream(row) : undefined;
  }

  private follow(id: string, submissionId: SubmissionId) {
    if (this.tracking.has(id)) return;
    this.tracking.add(id);
    void (async () => {
      try {
        const submission = await this.ports.harness.submission(
          submissionId,
          context,
        );
        const record = submission ? await submission.wait(context) : undefined;
        if (!this.closed) await this.settle(id, record);
      } catch (error) {
        if (!this.closed) console.error("dream.follow", errorText(error));
      } finally {
        this.tracking.delete(id);
      }
    })();
  }

  private async settle(id: string, record: SubmissionRecord | undefined) {
    const row = await this.db.get<Row>(
      `SELECT * FROM neo_dreams WHERE id = ? AND status = 'running'`,
      id,
    );
    if (!row) return;
    const completed = record?.status === "done";
    const report = completed
      ? await this.answer(row.conversation_id, record.answer)
      : null;
    const error = completed
      ? null
      : record
        ? `${record.reason ?? "failed"}${record.detail === undefined ? "" : `: ${JSON.stringify(record.detail).slice(0, 500)}`}`
        : "The dream was lost before it started";
    const time = this.now();
    await this.db.transaction(async (tx) => {
      const applied = await this.ports.memories.finish(
        tx,
        dreamKey(id),
        completed,
      );
      await tx.run(
        `UPDATE neo_dreams SET status = ?, report = ?, error = ?, applied = ?, ended_at = ? WHERE id = ?`,
        completed ? "completed" : "failed",
        completed ? (report ?? "") : null,
        error,
        applied,
        time,
        id,
      );
    });
    const dream = await this.get(id);
    if (dream) await this.ports.settled(dream);
  }

  private async answer(conversationId: number, entryId: unknown) {
    if (!isConversationId(conversationId)) return null;
    const conversation = await this.ports.harness.conversation(
      conversationId,
      context,
    );
    if (!conversation) return null;
    const page = await conversation.entries(
      { order: "descending" },
      50,
      undefined,
      context,
    );
    const entry = page.items.find((e) => e.id === entryId);
    return entry ? textOf(entry) : null;
  }

  private async brief(input: {
    from: number | null;
    to: number | null;
    health: WikiHealth;
  }) {
    const { memories } = this.ports;
    const review = await memories.leastChecked(REVIEW_BATCH);
    const total = await memories.count();
    const essential = await memories.list("essential");
    const range =
      input.to === null
        ? "There is no conversation history yet."
        : input.from === null
          ? `Every message so far is new: history messages up to ${input.to}.`
          : input.to <= input.from
            ? "No new messages since your last dream; spend this pass on checking and tidying."
            : `New since your last dream: history messages after ${input.from}, up to ${input.to}.`;
    const { health } = input;
    return `This is your dreaming pass. Nobody is waiting and nothing you write here reaches the person. Consolidate your memory.

Your memory has four layers:
1. Conversation history: the full record of what happened, and the ground truth. Read it with history_read and recall.
2. Memories: short notes (remember, forget_memory, confirm_memories, set_memory_inclusion, list_memories).
3. The wiki under ${WIKI_ROOT}: linked Markdown pages you write and keep, one page per subject (a person, a project, a place, a routine), with ${WIKI_INDEX} listing every page with a one-line hook.
4. What every prompt carries: your essential memories and the head of ${WIKI_INDEX}. Keep it small: it costs every turn, and a wrong line there misleads every turn.

${range}

Do this, in order:
1. Read the new history (history_read with before, starting after the newest message and paging back).
2. Check memories against the history, starting with those least recently checked (below). A memory the history contradicts: correct it (remember with its memoryId, basis "checked" and the sourceMessageId that shows it). One the history no longer supports, or that is stale or merged into another: forget it. One you checked and found right: confirm_memories. Never change a memory just to reword it.
3. Capture what is missing and will still matter in weeks: preferences, lasting facts, decisions, commitments, and tested rules with how you know them and the traps around them. Record the basis honestly: "person" when they said it, "checked" when the history or a file shows it, "inferred" otherwise. Skip what can be read again cheaply and passing task state.
4. Keep the wiki: put detail and cross-message synthesis in pages, quoting key terms, names, numbers and dates exactly. Move detail out of essential memories into a page and leave a short memory that points to it. Link related pages with relative Markdown links, and keep ${WIKI_INDEX} short.
5. Fix the wiki's health (below): repoint or remove dangling links, link or merge orphan pages, and keep the whole wiki under its budget. It must stay much smaller than the history it summarizes: merge and prune instead of growing.
6. End with a short report: what you changed and why, in a few lines.

Memories: ${total} of ${MEMORY_LIMIT}; essential ones share ${ESSENTIAL_BUDGET_BYTES} bytes (${essential.length} now).
Least recently checked:
${review.map(line).join("\n") || "(none)"}

Wiki health: ${health.pages} pages, ${health.bytes} of ${health.budget} bytes.
Dangling links: ${health.dangling.map((d) => `${d.from} → ${d.to}`).join("; ") || "none"}.
Orphan pages (nothing links to them): ${health.orphans.join(", ") || "none"}.`;
  }
}

function line(m: Memory) {
  return JSON.stringify({
    memoryId: m.id,
    text: m.text,
    basis: m.basis,
    inclusion: m.kind,
    sourceMessageId: m.sourceMessageId,
    revision: m.revision,
    checkedAt:
      m.checkedAt === null ? null : new Date(m.checkedAt).toISOString(),
    personControlled: m.userControlled,
  });
}

function toDream(row: Row): Dream {
  const fields = {
    id: row.id,
    fromMessageId: row.from_message_id,
    toMessageId: row.to_message_id,
    startedAt: row.started_at,
  };
  switch (row.status) {
    case "running":
      return { status: "running", ...fields };
    case "completed":
      return {
        status: "completed",
        ...fields,
        report: row.report ?? "",
        applied: row.applied,
        endedAt: row.ended_at ?? row.started_at,
      };
    case "failed":
      return {
        status: "failed",
        ...fields,
        error: row.error ?? "failed",
        endedAt: row.ended_at ?? row.started_at,
      };
    default: {
      const exhaustive: never = row.status;
      return exhaustive;
    }
  }
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
