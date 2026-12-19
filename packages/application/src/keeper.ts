import { BELL_RETRY, max, SEASON_SECONDS, settlementDeadline } from "@volgarden/domain";
import { type Game, type Log, type Snapshot, seconds } from "./ports";

export class RunKeeper {
  private busy = false;
  private retryAt = 0;
  private delay = 1000;
  constructor(private readonly game: Game & { log: Log }) {}
  async step(snapshot: Snapshot) {
    const { clock, log } = this.game;
    if (this.busy) return "busy";
    if (clock.nowMs() < this.retryAt) return "backoff";
    this.busy = true;
    try {
      const decision = await this.act(snapshot);
      this.delay = 1000;
      return decision;
    } catch {
      this.retryAt = clock.nowMs() + this.delay;
      this.delay = Math.min(this.delay * 2, 30000);
      log.warn("Keeper action failed. Retrying after a pause.");
      return "error";
    } finally {
      this.busy = false;
    }
  }
  private async act({ market: m, slot }: Snapshot) {
    const { actions, store, clock } = this.game;
    const now = max(seconds(clock), m.lastAt);
    if (m.phase !== "idle" && now >= settlementDeadline(m)) {
      await actions.voidSeason();
      return "void";
    }
    if (m.phase === "live" && now - m.openedAt >= SEASON_SECONDS) {
      await actions.ringBell();
      return "ring";
    }
    if (m.phase === "drawing" && now - m.bellRequestedAt >= BELL_RETRY) {
      await actions.ringBell();
      return "retry";
    }
    if (!m.crank || slot - m.lastTickSlot >= 100n) {
      await actions.repairCrank();
      return "repair";
    }
    const settled = new Set(m.results.filter((r) => r.openPositions > 0).map((r) => r.seasonId));
    if (!settled.size) return "idle";
    const players = await store.openPositions();
    let failed = false;
    let harvested = false;
    for (const player of players) {
      if (!settled.has(player.seasonId)) continue;
      try {
        await actions.harvest(player.owner);
        harvested = true;
      } catch {
        failed = true;
      }
    }
    if (failed) throw Error("Harvest failed");
    return harvested ? "harvest" : "idle";
  }
}
