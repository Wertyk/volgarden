import { isFresh, openingMeter, openingRate, phaseAt, positionValue, sqrt, strike } from "./season";
import {
  hasPosition,
  MAX_U64,
  type MarketView,
  MIN_TRADE,
  max,
  min,
  type PlayerView,
  PPM,
  type SeasonResultView,
  SHARE,
  type Side,
  WARMUP_SECONDS,
} from "./views";

export type Refusal =
  | "Overflow"
  | "TradingClosed"
  | "ZeroAmount"
  | "TradeTooSmall"
  | "InvalidRateWindow"
  | "InvalidStrikeMultiplier"
  | "InvalidFee"
  | "InvalidSeedMax"
  | "ResultMissing"
  | "InvalidPayout"
  | "InsufficientEscrow"
  | "InvalidPositionCount"
  | "NoPrice"
  | "StalePrice"
  | "WarmingUp"
  | "SeedTooSmall"
  | "SlotOccupied"
  | "InsufficientBalance"
  | "InvalidReserves"
  | "FeeConsumesTrade"
  | "NoPosition"
  | "WrongSeason"
  | "InsufficientShares"
  | "Slippage"
  | "SeasonActive";
type Failure = { ok: false; error: Refusal };
export type Quote =
  | Failure
  | {
      ok: true;
      out: bigint;
      fee: bigint;
      harvested: bigint | null;
      stormReserve: bigint;
      calmReserve: bigint;
      collateral: bigint;
      strike: bigint;
      openedAt: bigint;
      seasonId: bigint;
    };

const fail = (error: Refusal): Failure => ({ ok: false, error });
const ceil = (n: bigint, d: bigint) => (n + d - 1n) / d;
const seedMin = 100n * SHARE;
const overflow = (...values: bigint[]) => values.some((v) => v > MAX_U64 || v < 0n);
function closedPnl(p: PlayerView, proceeds: bigint) {
  const profit = proceeds - p.invested;
  const pnl = p.pnl + profit - p.realized;
  const fits = (v: bigint) => BigInt.asIntN(64, v) === v;
  return fits(profit) && fits(pnl) ? pnl : null;
}

export function quoteHarvest(
  p: PlayerView,
  result: SeasonResultView | undefined,
  treasury: bigint,
) {
  if (!hasPosition(p)) return fail("NoPosition");
  if (!result || p.seasonId === 0n || result.seasonId !== p.seasonId) return fail("ResultMissing");
  if (result.stormPpm < 0n || result.stormPpm > PPM) return fail("InvalidPayout");
  const amount = positionValue(p, result.stormPpm);
  if (amount > result.escrow) return fail("InsufficientEscrow");
  if (!result.openPositions) return fail("InvalidPositionCount");
  const openPositions = result.openPositions - 1;
  const remaining = result.escrow - amount;
  const balance = p.balance + amount;
  const proceeds = p.proceeds + amount;
  const pnl = closedPnl(p, proceeds);
  const nextTreasury = treasury + (openPositions === 0 ? remaining : 0n);
  if (overflow(nextTreasury, balance, proceeds) || pnl === null) return fail("Overflow");
  return {
    ok: true as const,
    amount,
    balance,
    pnl,
    openPositions,
    escrow: openPositions === 0 ? 0n : remaining,
    treasury: nextTreasury,
  };
}

function checkConfig(config: MarketView["config"]): Failure | undefined {
  if (config.rateWindow < 1 || config.rateWindow > 1800) return fail("InvalidRateWindow");
  if (config.strikeMulPpm <= 0n) return fail("InvalidStrikeMultiplier");
  if (config.feePpm < 0n || config.feePpm >= PPM) return fail("InvalidFee");
  if (config.seedMax < seedMin) return fail("InvalidSeedMax");
}
function reserves(side: Side, selected: bigint, other: bigint) {
  return side === "storm"
    ? { stormReserve: selected, calmReserve: other }
    : { stormReserve: other, calmReserve: selected };
}
function valid(s: bigint, c: bigint, collateral: bigint) {
  return s > 0n && c > 0n && s <= collateral && c <= collateral;
}

export function quoteBuy(
  m: MarketView,
  p: PlayerView,
  time: bigint,
  side: Side,
  amount: bigint,
  minOut = 0n,
): Quote {
  const now = max(time, m.lastAt);
  if (m.phase !== "idle" && phaseAt(m, now).phase !== "trading") return fail("TradingClosed");
  if (overflow(amount, minOut)) return fail("Overflow");
  if (amount === 0n) return fail("ZeroAmount");
  if (amount < MIN_TRADE) return fail("TradeTooSmall");
  const invalid = checkConfig(m.config);
  if (invalid) return invalid;
  let { treasury, seasonId, openedAt, collateral, openPositions, stormReserve, calmReserve } = m;
  let k = m.strike;
  let balance = p.balance;
  let harvested: bigint | null = null;
  let freed: bigint | undefined;
  if (hasPosition(p) && (m.phase === "idle" || p.seasonId !== seasonId)) {
    const h = quoteHarvest(
      p,
      m.results.find((r) => r.seasonId === p.seasonId),
      treasury,
    );
    if (!h.ok) return h;
    balance = h.balance;
    treasury = h.treasury;
    harvested = h.amount;
    if (!h.openPositions) freed = p.seasonId;
  }
  if (m.phase === "idle") {
    if (m.meter.samples === 0n || m.meter.prevPrice <= 0n) return fail("NoPrice");
    if (
      now < m.meter.lastTickAt ||
      now - m.meter.lastTickAt > 1n ||
      !isFresh(now, m.meter.publishedAt)
    )
      return fail("StalePrice");
    const meter = openingMeter(m, now);
    if (meter.measuredSeconds < WARMUP_SECONDS) return fail("WarmingUp");
    const seed = min(m.config.seedMax, treasury / 10n);
    if (seed < seedMin) return fail("SeedTooSmall");
    seasonId++;
    if (overflow(seasonId)) return fail("Overflow");
    if (
      m.results.some(
        (r) =>
          r.seasonId % 32n === seasonId % 32n &&
          r.seasonId !== freed &&
          (r.openPositions !== 0 || r.escrow !== 0n),
      )
    )
      return fail("SlotOccupied");
    treasury -= seed;
    collateral = stormReserve = calmReserve = seed;
    openedAt = now;
    openPositions = 0;
    k = strike(openingRate(m, now), m.config.strikeMulPpm);
  }
  if (balance < amount) return fail("InsufficientBalance");
  if (!valid(stormReserve, calmReserve, collateral)) return fail("InvalidReserves");
  const fee = ceil(amount * m.config.feePpm, PPM);
  if (fee >= amount) return fail("FeeConsumesTrade");
  const net = amount - fee;
  const other = (side === "storm" ? calmReserve : stormReserve) + net;
  const selected = ceil(stormReserve * calmReserve, other);
  const out = (side === "storm" ? stormReserve : calmReserve) + net - selected;
  collateral += net;
  const entering = p.seasonId !== seasonId;
  if (
    overflow(
      collateral,
      treasury + fee,
      (entering ? 0n : p.invested) + amount,
      (harvested === null ? p[side] : 0n) + out,
    ) ||
    (entering && p.seasonsPlayed === MAX_U64) ||
    ((!hasPosition(p) || harvested !== null) && openPositions === 0xffffffff)
  )
    return fail("Overflow");
  if (out < minOut) return fail("Slippage");
  return {
    ok: true,
    out,
    fee,
    harvested,
    collateral,
    ...reserves(side, selected, other),
    strike: k,
    openedAt,
    seasonId,
  };
}

export function quoteSell(
  m: MarketView,
  p: PlayerView,
  now: bigint,
  side: Side,
  shares: bigint,
  minOut = 0n,
): Quote {
  if (phaseAt(m, now).phase !== "trading") return fail("TradingClosed");
  if (shares === 0n) return fail("ZeroAmount");
  if (overflow(shares, minOut)) return fail("Overflow");
  if (!hasPosition(p)) return fail("NoPosition");
  if (p.seasonId !== m.seasonId) return fail("WrongSeason");
  if (p[side] < shares) return fail("InsufficientShares");
  const { stormReserve: s, calmReserve: c, collateral } = m;
  if (!valid(s, c, collateral)) return fail("InvalidReserves");
  const x = (side === "storm" ? s : c) + shares;
  const y = side === "storm" ? c : s;
  if (overflow(x)) return fail("Overflow");
  if (x > collateral) return fail("InvalidReserves");
  const d = (x - y) ** 2n + 4n * s * c;
  const root = sqrt(d);
  const ceiling = root * root === d ? root : root + 1n;
  const gross = (x + y - ceiling) / 2n;
  if (gross < MIN_TRADE) return fail("TradeTooSmall");
  const invalid = checkConfig(m.config);
  if (invalid) return invalid;
  const fee = ceil(gross * m.config.feePpm, PPM);
  if (fee >= gross) return fail("FeeConsumesTrade");
  const out = gross - fee;
  if (overflow(m.treasury + fee, p.balance + out, p.proceeds + out)) return fail("Overflow");
  if (p.storm + p.calm === shares) {
    if (!m.openPositions) return fail("InvalidPositionCount");
    if (closedPnl(p, p.proceeds + out) === null) return fail("Overflow");
  }
  if (out < minOut) return fail("Slippage");
  return {
    ok: true,
    out,
    fee,
    harvested: null,
    collateral: collateral - gross,
    ...reserves(side, x - gross, y - gross),
    strike: m.strike,
    openedAt: m.openedAt,
    seasonId: m.seasonId,
  };
}
