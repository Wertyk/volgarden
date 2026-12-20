import {
  forecastPayout,
  type MarketView,
  MIN_TRADE,
  max,
  min,
  type PlayerView,
  PPM,
  phaseAt,
  quoteBuy,
  quoteSell,
  SHARE,
  type Side,
  sqrt,
  stormPricePpm,
  TRADE_SECONDS,
} from "@volgarden/domain";
import { type Intent, PlaceTrade } from "./player";
import { ChainTime, type Game, type Log, type Random } from "./ports";

export type Strategy = (market: MarketView, me: PlayerView, random: Random) => Intent | null;
const pick = (random: Random): Side => (random.next() < 0.5 ? "storm" : "calm");
const opposite = (side: Side): Side => (side === "storm" ? "calm" : "storm");
const held = (m: MarketView, p: PlayerView, side: Side) =>
  m.phase === "live" && m.seasonId === p.seasonId ? p[side] : 0n;
const poolSize = (m: MarketView) =>
  m.phase === "idle" ? min(m.config.seedMax, m.treasury / 10n) : m.collateral;
const maximum = (pool: bigint) => (pool * 6n) / 100n;
const minimum = (pool: bigint) => max(MIN_TRADE, (pool + 99n) / 100n);

// The reserve product starts at seed squared and only grows by rounding.
const seedCeiling = (m: MarketView) => min(m.config.seedMax, sqrt(m.stormReserve * m.calmReserve));

export function grantCoversOrder(m: MarketView) {
  return 1000n * SHARE >= minimum(poolSize(m));
}

export function minimumBalance(m: MarketView) {
  // Keep a resident that can still afford the first order of a new season.
  return minimum(m.phase === "idle" ? poolSize(m) : seedCeiling(m));
}

function order(
  m: MarketView,
  p: PlayerView,
  kind: Intent["kind"],
  side: Side,
  amount: bigint,
): Intent | null {
  const available = kind === "buy" ? p.balance : held(m, p, side);
  const input = min(amount, available);
  if (input < minimum(poolSize(m))) return null;
  const quote = (kind === "buy" ? quoteBuy : quoteSell)(m, p, m.lastAt, side, input);
  return quote.ok ? { kind, side, amount: input } : null;
}

function noise(m: MarketView, p: PlayerView, r: Random, side: Side, sell: Side) {
  const pool = poolSize(m);
  const amount = (pool * BigInt(105 + Math.floor(r.next() * 100))) / 10000n;
  if (held(m, p, sell) >= minimum(pool)) return order(m, p, "sell", sell, amount * 2n);
  return order(m, p, "buy", side, amount);
}

export const Breeze: Strategy = (m, p, r) => {
  const side = pick(r);
  return noise(m, p, r, side, side);
};
function leader(m: MarketView, r: Random) {
  const q = stormPricePpm(m);
  return q === PPM / 2n ? pick(r) : q > PPM / 2n ? "storm" : "calm";
}
export const Momentum: Strategy = (m, p, r) => {
  const side = leader(m, r);
  return noise(m, p, r, side, r.next() < 0.3 ? side : opposite(side));
};
export const Contrarian: Strategy = (m, p, r) => {
  const side = leader(m, r);
  return noise(m, p, r, opposite(side), held(m, p, side) ? side : opposite(side));
};

export const Meteorologist: Strategy = (m, p, r) => {
  if (m.phase !== "live" || phaseAt(m, m.lastAt).phase !== "trading" || m.strike <= 0n) return null;
  const elapsed = max(1n, m.lastAt - m.openedAt + 1n);
  const price = stormPricePpm(m);
  const edge = forecastPayout(m, elapsed).stormPpm - price;
  const gap = max(edge, -edge);
  if (gap <= m.config.feePpm + 5000n) return null;
  const target = (gap * BigInt(35 + Math.floor(r.next() * 15))) / 100n;
  const wanted: Side = edge > 0n ? "storm" : "calm";
  const wrong = opposite(wanted);
  const low = minimum(m.collateral);
  const selling = held(m, p, wrong) >= low;
  const side = selling ? wrong : wanted;
  const quote = selling ? quoteSell : quoteBuy;
  let left = low;
  let right = min(maximum(m.collateral), selling ? p[side] : p.balance);
  if (right < left) return null;

  // Price impact is monotone. Find the first quote that closes the desired
  // fraction, or use the largest legal order if the forecast is far away.
  while (left < right) {
    const amount = (left + right) / 2n;
    const q = quote(m, p, m.lastAt, side, amount);
    if (!q.ok) return null;
    const move = stormPricePpm({ ...m, ...q }) - price;
    if (max(move, -move) < target) left = amount + 1n;
    else right = amount;
  }
  const q = quote(m, p, m.lastAt, side, left);
  if (!q.ok) return null;
  const move = stormPricePpm({ ...m, ...q }) - price;
  if (max(move, -move) >= gap) return null;
  return { kind: selling ? "sell" : "buy", side, amount: left };
};

export interface Bot {
  owner: string;
  strategy: Strategy;
}

function budget(m: MarketView, players: PlayerView[], owners: Set<string>) {
  if (m.phase === "idle") return (poolSize(m) * 6n) / 10n;
  // Recover a lower bound on the opening seed even after a restart. Each
  // buy added at most its unrounded net, each sale removed at least its
  // unrounded gross. The leaderboard includes fully sold positions.
  const net = PPM - m.config.feePpm;
  if (net <= 0n) return 0n;
  let seed = m.collateral;
  let spent = 0n;
  for (const p of players) {
    if (p.seasonId !== m.seasonId) continue;
    seed -= (p.invested * net) / PPM;
    seed += (p.proceeds * PPM) / net;
    if (owners.has(p.owner)) spent += p.invested;
  }
  seed = min(seed, seedCeiling(m));
  // Unlock 20% immediately and the remaining 40% over the trading window.
  const elapsed = max(0n, m.lastAt - m.openedAt);
  return (seed * (20n * TRADE_SECONDS + 40n * elapsed)) / (100n * TRADE_SECONDS) - spent;
}

export class RunBots {
  private readonly time = new ChainTime();
  private idleSince?: number;
  private nextAt = 0;
  private busy = false;
  private session = 0;
  private makerTurn = false;
  private previous?: MarketView;
  private allowed?: (market: MarketView) => boolean;
  private readonly quietUntil = { storm: 0, calm: 0 };
  private readonly owners: Set<string>;
  constructor(
    private readonly game: Game & { random: Random; log: Log },
    private bots: readonly Bot[],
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
  // The adapter checks again after signing, just before sending.
  canSendTrade() {
    return !!this.previous && !!this.allowed?.(this.previous);
  }
  observe(m: MarketView) {
    this.time.now(m, this.game.clock);
    const previous = this.previous;
    if (previous === m) return;
    this.previous = m;
    if (m.phase !== "live") return;
    // Only the traded side's outstanding supply changes, for both buys
    // and sales. Include our own fills conservatively, even during RPCs.
    for (const side of ["storm", "calm"] as const) {
      const reserve = side === "storm" ? "stormReserve" : "calmReserve";
      const before =
        previous?.phase === "live" && previous.seasonId === m.seasonId
          ? previous.collateral - previous[reserve]
          : 0n;
      if (m.collateral - m[reserve] !== before)
        this.quietUntil[side] = this.game.clock.nowMs() + 2000;
    }
  }
  async step(m: MarketView, visitors: number) {
    this.observe(m);
    const { clock, random, store, log } = this.game;
    const now = clock.nowMs();
    const phase = phaseAt(m, this.time.now(m, clock)).phase;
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
    this.nextAt = now + 2500 + Math.floor(random.next() * 3200);
    try {
      const players = await store.leaderboard();
      const remaining = budget(m, players, this.owners);
      const others = this.bots.filter((b) => b.strategy !== Meteorologist);
      const maker = this.bots.find((b) => b.strategy === Meteorologist);
      const other = others[Math.floor(random.next() * others.length)];
      const candidates = this.makerTurn || !other ? [maker, other] : [other];
      this.makerTurn = phase === "idle" || !this.makerTurn;
      for (const bot of candidates) {
        if (!bot) continue;
        const me = players.find((p) => p.owner === bot.owner);
        if (!me) continue;
        const intent = bot.strategy(m, me, random);
        if (!intent || now < this.quietUntil[intent.side]) continue;
        const pool = poolSize(m);
        const available =
          intent.kind === "buy" ? min(me.balance, remaining) : held(m, me, intent.side);
        const amount = min(intent.amount, min(maximum(pool), available));
        if (amount < minimum(pool)) continue;
        this.allowed = (fresh) =>
          this.session === session &&
          this.idleSince === idleSince &&
          fresh.seasonId === m.seasonId &&
          phaseAt(fresh, this.time.now(fresh, clock)).phase === phase &&
          poolSize(fresh) === pool &&
          fresh.stormReserve === m.stormReserve &&
          fresh.calmReserve === m.calmReserve &&
          clock.nowMs() >= this.quietUntil[intent.side];
        return await new PlaceTrade(this.game, this.time).run(
          me.owner,
          { ...intent, amount },
          10000n,
          this.allowed,
        );
      }
    } catch (error) {
      log.warn("Bot skipped a trade.", { error });
    } finally {
      this.allowed = undefined;
      this.busy = false;
    }
  }
}
