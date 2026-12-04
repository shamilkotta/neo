import type { Wake } from "@earendil-works/pi-durable";
import type { Alarm } from "../host";

export const RECOVERY_MS = 60_000;

type Armed = { kind: "unknown" } | { kind: "known"; at: number | undefined };

const UNKNOWN: Armed = { kind: "unknown" };

export class Waker {
  private armed: Armed = UNKNOWN;
  private arming: Promise<void> = Promise.resolve();
  private waking: Promise<void> | undefined;

  constructor(
    private readonly alarm: Alarm,
    private readonly earliest: (extra?: Wake) => Promise<number | undefined>,
    private readonly now: () => number,
  ) {}

  arm(extra?: Wake) {
    this.arming = this.arming
      .catch(() => {})
      .then(async () => this.set(await this.earliest(extra)));
    return this.arming;
  }

  wake(work: () => Promise<void>) {
    this.waking ??= (async () => {
      try {
        this.armed = UNKNOWN;
        await this.alarm.set(this.now() + RECOVERY_MS);
        await work();
      } finally {
        this.waking = undefined;
        this.armed = UNKNOWN;
        await this.arm();
      }
    })();
    return this.waking;
  }

  async disarm() {
    this.armed = UNKNOWN;
    await this.set(undefined);
  }

  private async set(at: number | undefined) {
    if (this.armed.kind === "known" && this.armed.at === at) return;
    this.armed = { kind: "known", at };
    await this.alarm.set(at);
  }
}
