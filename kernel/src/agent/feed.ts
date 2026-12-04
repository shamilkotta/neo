import type { AgentId, AgentStatus, AgentTopic } from "@neo/client";
import type { CoordinatorLink } from "../links";

const LIVE_FLUSH_MS = 50;

type Target = { link: CoordinatorLink; agentId: AgentId };

export class Feed {
  private readonly unsynced = new Set<AgentTopic>();
  private syncing: Promise<void> | undefined;
  private watched = false;
  private buffer: unknown[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly target: () => Target | undefined,
    private readonly status: () => Promise<AgentStatus | undefined>,
  ) {}

  changed(topics: AgentTopic[]) {
    for (const topic of topics) this.unsynced.add(topic);
    this.syncing ??= this.drain().finally(() => {
      this.syncing = undefined;
    });
  }

  watch(on: boolean) {
    this.watched = on;
    if (!on) this.buffer = [];
  }

  push(event: unknown) {
    if (!this.watched) return;
    this.buffer.push(event);
    this.timer ??= setTimeout(() => this.flush(), LIVE_FLUSH_MS);
  }

  private async drain() {
    while (this.unsynced.size > 0) {
      const batch = [...this.unsynced];
      this.unsynced.clear();
      const target = this.target();
      if (!target) continue;
      const status = batch.includes("status")
        ? await this.status().catch(() => undefined)
        : undefined;
      this.watched = await target.link
        .changed(target.agentId, batch, status)
        .then(({ watched }) => watched)
        .catch(() => this.watched);
    }
  }

  private flush() {
    this.timer = undefined;
    const events = this.buffer;
    this.buffer = [];
    const target = this.target();
    if (events.length === 0 || !target) return;
    void target.link.live(target.agentId, events).catch(() => {});
  }
}
