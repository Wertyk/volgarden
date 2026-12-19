import {
  forecastPayout,
  type MarketView,
  MIN_TRADE,
  max,
  min,
  type PlayerView,
  phaseAt,
  SHARE,
  type Side,
  stormPricePpm,
} from "@volgarden/domain";
import { type Intent, PlaceTrade } from "./player";
import { type Game, type Log, type Random, seconds } from "./ports";

export type Strategy = (market: MarketView, me: PlayerView, random: Random) => Intent | null;
const buy = (side: Side, amount: bigint): Intent => ({ kind: "buy", side, amount });
const pick = (random: Random): Side => (random.next() < 0.5 ? "storm" : "calm");
const small = (random: Random) => BigInt(1 + Math.floor(random.next() * 5)) * SHARE;
const held = (m: MarketView, p: PlayerView, side: Side) =>
  m.phase === "live" && m.seasonId === p.seasonId ? p[side] : 0n;

export const Breeze: Strategy = (m, p, r) => {
  const side = pick(r);
  const shares = held(m, p, side);
  if (shares > 0n && r.next() < 0.3) return { kind: "sell", side, amount: min(shares, small(r)) };
  return buy(side, small(r));
};
export const Momentum: Strategy = (m, _p, r) => {
  const q = stormPricePpm(m);
  return buy(q === 500000n ? pick(r) : q > 500000n ? "storm" : "calm", small(r));
};
export const Contrarian: Strategy = (m, p, r) => {
  const q = stormPricePpm(m);
  if (q > 400000n && q < 600000n) return null;
  const side = q >= 600000n ? "storm" : "calm";
  const shares = held(m, p, side);
  return shares
    ? { kind: "sell", side, amount: min(shares, small(r)) }
    : buy(side === "storm" ? "calm" : "storm", small(r));
};
export const Meteorologist: Strategy = (m, _p, r) => {
  if (m.phase !== "live" || phaseAt(m, m.lastAt).phase !== "trading") return null;
  const elapsed = max(1n, m.lastAt - m.openedAt + 1n);
  const edge = forecastPayout(m, elapsed).stormPpm - stormPricePpm(m);
  if (max(edge, -edge) < m.config.feePpm + 10000n) return null;
  return buy(edge > 0n ? "storm" : "calm", small(r) / 3n);
};
export interface Bot {
  owner: string;
  strategy: Strategy;
}
export class RunBots {
  private idleSince?: number;
  private nextAt = 0;
  private busy = false;
  private session = 0;
  private readonly owners: Set<string>;
  constructor(
    private readonly game: Game & { random: Random; log: Log },
    private bots: readonly Bot[],
    private readonly cap = 100n * SHARE,
  ) {
    this.owners = new Set(bots.map((b) => b.owner));
  }
  stop() {
    this.session++;
    this.idleSince = undefined;
  }
  replace(bots: readonly Bot[]) {
    this.stop();
    this.bots = bots;
    // Keep retired owners in the gross season cap.
    for (const bot of bots) this.owners.add(bot.owner);
  }
  async step(m: MarketView, visitors: number) {
    const { clock, random, store, log } = this.game;
    const now = clock.nowMs();
    const phase = phaseAt(m, seconds(clock)).phase;
    if (visitors <= 0) this.stop();
    if (visitors <= 0 || phase !== "idle") this.idleSince = undefined;
    if (!this.bots.length || visitors <= 0 || this.busy) return;
    if (phase === "idle") {
      this.idleSince ??= now;
      if (now - this.idleSince < 4000) return;
    } else if (phase !== "trading") return;
    if (now < this.nextAt) return;
    const session = this.session;
    const idleSince = this.idleSince;
    this.busy = true;
    this.nextAt = now + 2500 + Math.floor(random.next() * 6500);
    try {
      const bot = this.bots[Math.floor(random.next() * this.bots.length)];
      const players = (await store.leaderboard()).filter((p) => this.owners.has(p.owner));
      const me = players.find((p) => p.owner === bot.owner);
      if (!me) return;
      const intent = bot.strategy(m, me, random);
      if (!intent || (phase === "idle" && intent.kind !== "buy")) return;
      // Gross season investment survives full sales and server restarts.
      const season = phase === "idle" ? m.seasonId + 1n : m.seasonId;
      const spent = players.reduce((sum, p) => sum + (p.seasonId === season ? p.invested : 0n), 0n);
      const seed = phase === "idle" ? min(m.config.seedMax, m.treasury / 10n) : m.collateral;
      const remaining = min(this.cap, seed / 50n) - spent;
      const amount =
        intent.kind === "buy" ? min(intent.amount, min(me.balance, remaining)) : intent.amount;
      if (amount < MIN_TRADE) return;
      return await new PlaceTrade(this.game).run(
        me.owner,
        { ...intent, amount },
        10000n,
        (fresh) =>
          this.session === session &&
          this.idleSince === idleSince &&
          fresh.seasonId === m.seasonId &&
          fresh.phase === m.phase,
      );
    } catch {
      log.warn("Bot skipped a trade.");
    } finally {
      this.busy = false;
    }
  }
}
