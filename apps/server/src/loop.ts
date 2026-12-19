import type { MarketFeed, Snapshot } from "@volgarden/application";
import { max } from "@volgarden/domain";
import { failure, type Log } from "./log";

export class MarketLoop {
  private timer?: ReturnType<typeof setInterval>;
  private unsubscribe?: () => void;
  private stopped = false;
  private polling = false;
  private lastSocketSlot = -1n;
  private received = -Infinity;
  private latest?: Snapshot;
  private lastSettled?: bigint;
  private running = new Set<Promise<void>>();
  constructor(
    private feed: MarketFeed,
    private step: (snapshot: Snapshot) => Promise<void>,
    private log: Log,
  ) {}
  get seasonId() {
    return this.latest?.market.seasonId;
  }
  start() {
    this.unsubscribe = this.feed.subscribe(this.deliver, () => {});
    // An unscheduled or stalled crank generates no account notifications.
    void this.poll();
    this.timer = setInterval(() => void this.poll(), 2000);
  }
  private async poll() {
    if (this.polling || Date.now() - this.received < 1800) return;
    this.polling = true;
    try {
      const snapshot = await this.feed.snapshot();
      if (snapshot.slot !== this.lastSocketSlot) this.deliver(snapshot, false);
    } catch (error) {
      this.log(failure("snapshot_failed", "snapshot", this.seasonId, error));
    } finally {
      this.polling = false;
    }
  }
  private deliver = (snapshot: Snapshot, socket = true) => {
    if (this.stopped || (this.latest && snapshot.slot < this.latest.slot)) return;
    if (socket) this.lastSocketSlot = snapshot.slot;
    this.latest = snapshot;
    this.received = Date.now();
    const { market } = snapshot;
    // The result ring survives sleep. Skip history on startup and only emit new results,
    // even if harvesting changes their open position counts many times.
    this.lastSettled ??= market.phase === "idle" ? market.seasonId : market.seasonId - 1n;
    let newest = this.lastSettled;
    for (const result of market.results) {
      if (result.seasonId <= this.lastSettled) continue;
      if (result.seasonId > newest) newest = result.seasonId;
      this.log({
        event: "season_settled",
        season_id: String(result.seasonId),
        storm_ppm: Number(result.stormPpm),
        void: result.void,
        void_reason: result.voidReason,
      });
    }
    this.lastSettled = newest;
    const task = this.step(snapshot)
      .catch((error) => this.log(failure("step_failed", "step", market.seasonId, error)))
      .finally(() => this.running.delete(task));
    this.running.add(task);
  };
  crankHealth() {
    const snapshot = this.latest;
    const tick = snapshot?.market.meter.lastTickAt;
    // A feed outage can leave the last fresh tick behind the last crank slot.
    return {
      crankAgeSeconds: tick ? Math.max(0, Math.floor(Date.now() / 1000) - Number(tick)) : null,
      crankAgeSlots: snapshot?.market.lastTickSlot
        ? String(max(0n, snapshot.slot - snapshot.market.lastTickSlot))
        : null,
    };
  }
  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.unsubscribe?.();
    await Promise.allSettled(this.running);
  }
}

export async function shutdown(close: () => Promise<void>, force: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      force();
      resolve();
    }, 4500);
  });
  try {
    await Promise.race([close(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
