import {
  BELL_TIMEOUT,
  MAX_CLOCK_SKEW,
  MAX_PRICE_AGE,
  MAX_U64,
  type MarketView,
  max,
  min,
  type PlayerView,
  PPM,
  SEASON_SECONDS,
  type SeasonResultView,
  TRADE_SECONDS,
  WARMUP_SECONDS,
} from "./views";

export function settlementDeadline(m: Pick<MarketView, "openedAt">) {
  return m.openedAt + SEASON_SECONDS + BELL_TIMEOUT;
}

export function isFresh(now: bigint, publishedAt: bigint) {
  const age = now - publishedAt;
  return age >= -MAX_CLOCK_SKEW && age <= MAX_PRICE_AGE;
}

function smooth(meter: MarketView["meter"], sample: bigint, window: number) {
  meter.n = Math.min(meter.n + 1, window);
  meter.rate += (sample - meter.rate) / BigInt(meter.n);
}

function closeSecond(meter: MarketView["meter"], window: number) {
  smooth(meter, meter.secondSum, window);
  meter.measuredSeconds = Math.min(0xffffffff, meter.measuredSeconds + 1);
  meter.secondSum = 0n;
  meter.secondClosed = true;
}

export function openingMeter(m: MarketView, now: bigint) {
  const meter = { ...m.meter };
  if (meter.samples && !meter.secondClosed && meter.lastTickAt < max(now, m.lastAt))
    closeSecond(meter, m.config.rateWindow);
  return meter;
}

function imputeGap(meter: MarketView["meter"], gap: bigint, perSecond: bigint, window: number) {
  for (let i = 0n; i < min(gap - 1n, BigInt(window)); i++) smooth(meter, perSecond, window);
}

// Preview an unchanged price across missing seconds without committing
// imputed returns before the next observation.
export function openingRate(m: MarketView, now: bigint) {
  const meter = openingMeter(m, now);
  imputeGap(meter, max(now, m.lastAt) - meter.lastTickAt, 0n, m.config.rateWindow);
  return meter.rate;
}

export function phaseAt(m: MarketView, now: bigint) {
  const time = max(now, m.lastAt);
  if (m.phase === "idle") {
    const left = WARMUP_SECONDS - openingMeter(m, time).measuredSeconds;
    return left > 0
      ? { phase: "warmingUp" as const, secondsLeft: BigInt(left) }
      : { phase: "idle" as const, secondsLeft: 0n };
  }
  if (m.phase === "drawing")
    return { phase: "drawing" as const, secondsLeft: max(0n, settlementDeadline(m) - time) };
  const elapsed = max(time - m.openedAt, 0n);
  return elapsed < TRADE_SECONDS
    ? { phase: "trading" as const, secondsLeft: TRADE_SECONDS - elapsed }
    : { phase: "locked" as const, secondsLeft: max(0n, SEASON_SECONDS - elapsed) };
}
export function strike(rate: bigint, multiplier: bigint) {
  return min(4_000_000_000_000_000n, max(1_000_000n, (rate * multiplier) / PPM));
}
export function payoutPpm(rate: bigint, k: bigint) {
  if (k <= 0n) throw new RangeError("InvalidStrike");
  const stormPpm = (rate * rate * PPM) / (rate * rate + k * k);
  return { stormPpm, calmPpm: PPM - stormPpm };
}
export function stormPricePpm(m: MarketView) {
  const total = m.stormReserve + m.calmReserve;
  return total === 0n ? PPM / 2n : (m.calmReserve * PPM) / total;
}
export function positionValue(p: Pick<PlayerView, "storm" | "calm">, price: bigint | MarketView) {
  const q = typeof price === "bigint" ? price : stormPricePpm(price);
  if (q < 0n || q > PPM) throw new RangeError("InvalidPayout");
  return (p.storm * q + p.calm * (PPM - q)) / PPM;
}
export function realisedRate(m: MarketView, elapsed: bigint) {
  return elapsed <= 0n ? 0n : m.sumSq / elapsed;
}
// Integer Newton iteration starts above the root.
export function sqrt(n: bigint) {
  if (n < 2n) return n;
  let root = 1n << BigInt(Math.ceil(n.toString(2).length / 2));
  for (;;) {
    const next = (root + n / root) / 2n;
    if (next >= root) return root;
    root = next;
  }
}
export function impliedRate(k: bigint, q: bigint) {
  return q < 0n || q >= PPM ? null : sqrt((k * k * q) / (PPM - q));
}
export function sigmaBps(rate: bigint) {
  return (Math.sqrt(Number(rate * SEASON_SECONDS)) * 10000) / 1e9;
}

// The simulator counts the current trading second, so elapsed is 1..90.
export function forecastPayout(m: MarketView, elapsed: bigint) {
  const future = (m.sumSq + 60n * m.meter.rate) / (elapsed + 60n);
  const horizon = TRADE_SECONDS + 1n + SEASON_SECONDS;
  const predicted = (2n * m.sumSq + (horizon - 2n * elapsed) * future) / horizon;
  return payoutPpm(predicted, m.strike);
}

export function settlement(m: MarketView, randomness: bigint, timeout = false) {
  const voidReason: SeasonResultView["voidReason"] =
    timeout || m.lastAt >= settlementDeadline(m) ? 2 : m.coveredSeconds < 100 ? 1 : 0;
  const voided = voidReason !== 0;
  const bell = voided ? 0 : Number(TRADE_SECONDS + (randomness % (SEASON_SECONDS - TRADE_SECONDS)));
  const rate = voided ? 0n : m.checkpoints[bell].sumSq / BigInt(bell + 1);
  const payout = voided ? { stormPpm: PPM / 2n, calmPpm: PPM / 2n } : payoutPpm(rate, m.strike);
  const pool = positionValue({ storm: m.stormReserve, calm: m.calmReserve }, payout.stormPpm);
  return {
    ...payout,
    void: voided,
    voidReason,
    bell,
    rate,
    pool,
    escrow: m.openPositions === 0 ? 0n : m.collateral - pool,
  };
}

// Supply the market clock clamped to lastAt when replaying a complete market.
export function samplePrice(
  previous: MarketView["meter"],
  time: bigint,
  price: bigint,
  window: number,
  publishedAt?: bigint,
): MarketView["meter"] {
  const meter = { ...previous };
  const now = meter.samples === 0n ? time : max(time, meter.lastTickAt);
  const publication = publishedAt ?? now;
  if (price <= 0n || !isFresh(now, publication)) {
    if (meter.staleTicks === MAX_U64) throw new RangeError("Overflow");
    return { ...meter, staleTicks: meter.staleTicks + 1n };
  }
  if (meter.samples !== 0n) {
    const delta = price - meter.prevPrice;
    const square = min(20_000_000n, (max(delta, -delta) * 1_000_000_000n) / meter.prevPrice) ** 2n;
    if (delta !== 0n) meter.priceChanges++;
    const gap = now - meter.lastTickAt;
    if (gap === 0n) meter.secondSum += square;
    else {
      if (!meter.secondClosed) closeSecond(meter, window);
      meter.secondSum = square / gap;
      imputeGap(meter, gap, meter.secondSum, window);
    }
  }
  if (meter.secondSum > MAX_U64 || meter.samples === MAX_U64 || meter.priceChanges > MAX_U64)
    throw new RangeError("Overflow");
  return {
    ...meter,
    publishedAt: publication,
    secondClosed: false,
    prevPrice: price,
    lastTickAt: now,
    samples: meter.samples + 1n,
  };
}
