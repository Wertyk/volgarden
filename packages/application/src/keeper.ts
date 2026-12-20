import { BELL_RETRY, SEASON_SECONDS, settlementDeadline } from "@volgarden/domain";
import { ChainTime, type Game, type Log, type Snapshot } from "./ports";

class Backoff {
  private retryAt = 0;
  private delay = 1000;
  ready(now: number) {
    return now >= this.retryAt;
  }
  fail(now: number) {
    this.retryAt = now + this.delay;
    this.delay = Math.min(this.delay * 2, 30000);
  }
  reset() {
    this.delay = 1000;
    this.retryAt = 0;
  }
}

export class RunKeeper {
  private busy = false;
  private latest!: Snapshot;
  private readonly time = new ChainTime();
  private readonly repair = new Backoff();
  private readonly harvest = new Backoff();
  private bell = new Backoff();
  private lastBell?: string;
  constructor(private readonly game: Game & { log: Log }) {}
  async step(snapshot: Snapshot) {
    // Subscription deliveries can race a pending transaction or player scan.
    if (!this.latest || snapshot.slot >= this.latest.slot) {
      this.latest = snapshot;
      this.time.now(snapshot.market, this.game.clock);
    }
    if (this.busy) return "busy";
    this.busy = true;
    try {
      return await this.act();
    } finally {
      this.busy = false;
    }
  }
  private urgent(): "ring" | "retry" | "void" | undefined {
    const m = this.latest.market;
    const now = this.time.now(m, this.game.clock);
    if (m.phase !== "idle" && now >= settlementDeadline(m)) return "void";
    if (m.phase === "live" && now - m.openedAt >= SEASON_SECONDS) return "ring";
    if (m.phase === "drawing" && now - m.bellRequestedAt >= BELL_RETRY) return "retry";
  }
  private async settle(action: "ring" | "retry" | "void") {
    const { clock, actions, log } = this.game;
    const m = this.latest.market;
    const key = `${m.seasonId}:${action}:${m.bellRequestedAt}`;
    if (key !== this.lastBell) this.bell = new Backoff();
    this.lastBell = key;
    if (!this.bell.ready(clock.nowMs())) return "backoff";
    try {
      if (action === "void") await actions.voidSeason();
      else await actions.ringBell();
      this.bell.reset();
      return action;
    } catch (error) {
      this.bell.fail(clock.nowMs());
      log.warn("Settlement failed. Retrying after a pause.", { error });
      return "error";
    }
  }
  private async act() {
    const { actions, clock, log, store } = this.game;
    let urgent = this.urgent();
    if (urgent) return this.settle(urgent);
    const { market, slot } = this.latest;
    let repaired = false;
    if (!market.crank || slot - market.lastTickSlot >= 100n) {
      if (this.repair.ready(clock.nowMs())) {
        try {
          await actions.repairCrank();
          this.repair.reset();
          repaired = true;
        } catch (error) {
          this.repair.fail(clock.nowMs());
          log.warn("Crank repair failed. Retrying after a pause.", { error });
        }
        urgent = this.urgent();
        if (urgent) return this.settle(urgent);
      }
    } else this.repair.reset();
    if (!this.latest.market.results.some((r) => r.openPositions > 0))
      return repaired ? "repair" : "idle";
    if (!this.harvest.ready(clock.nowMs())) return "backoff";
    let count = 0;
    let failure: { error: unknown } | undefined;
    try {
      const players = await store.openPositions();
      for (const player of players) {
        urgent = this.urgent();
        if (urgent) return this.settle(urgent);
        if (count >= 4) break;
        if (
          !this.latest.market.results.some(
            (r) => r.seasonId === player.seasonId && r.openPositions > 0,
          )
        )
          continue;
        count++;
        try {
          await actions.harvest(player.owner);
        } catch (error) {
          failure = { error };
        }
      }
    } catch (error) {
      failure = { error };
    }
    urgent = this.urgent();
    if (urgent) return this.settle(urgent);
    if (failure) {
      this.harvest.fail(clock.nowMs());
      log.warn("Harvest failed. Retrying after a pause.", failure);
      return "error";
    }
    this.harvest.reset();
    return count ? "harvest" : repaired ? "repair" : "idle";
  }
}
