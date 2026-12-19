import {
  BELL_TIMEOUT,
  MAX_U64,
  type MarketView,
  max,
  min,
  type PlayerView,
  PPM,
  SEASON_SECONDS,
  TRADE_SECONDS,
  WARMUP_SECONDS,
} from "./views";

export function phaseAt(m: MarketView, now: bigint) {
  const time = max(now, m.lastAt);
  if (m.phase === "idle") {
    const left = WARMUP_SECONDS - m.meter.measuredSeconds;
    return left > 0
      ? { phase: "warmingUp" as const, secondsLeft: BigInt(left) }
      : { phase: "idle" as const, secondsLeft: 0n };
  }
  if (m.phase === "drawing")
    return { phase: "drawing" as const, secondsLeft: max(0n, m.firstBellAt + BELL_TIMEOUT - time) };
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
  const voided = timeout || m.coveredSeconds < 100;
  const bell = voided ? 0 : Number(TRADE_SECONDS + (randomness % (SEASON_SECONDS - TRADE_SECONDS)));
  const rate = voided ? 0n : m.checkpoints[bell].sumSq / BigInt(bell + 1);
  const payout = voided ? { stormPpm: PPM / 2n, calmPpm: PPM / 2n } : payoutPpm(rate, m.strike);
  const pool = positionValue({ storm: m.stormReserve, calm: m.calmReserve }, payout.stormPpm);
  return {
    ...payout,
    void: voided,
    bell,
    rate,
    pool,
    escrow: m.openPositions === 0 ? 0n : m.collateral - pool,
  };
}

// Replay fresh oracle samples, including gaps which affect smoothing but not warm-up.
export function samplePrice(
  previous: MarketView["meter"],
  time: bigint,
  price: bigint,
  window: number,
) {
  const meter = { ...previous };
  if (price <= 0n) return { ...meter, staleTicks: meter.staleTicks + 1n };
  const now = meter.samples === 0n ? time : max(time, meter.lastTickAt);
  if (meter.samples !== 0n) {
    const delta = price - meter.prevPrice;
    const square = min(20_000_000n, (max(delta, -delta) * 1_000_000_000n) / meter.prevPrice) ** 2n;
    if (delta !== 0n) meter.priceChanges++;
    const gap = now - meter.lastTickAt;
    const smooth = (x: bigint) => {
      meter.n = Math.min(meter.n + 1, window);
      meter.rate += (x - meter.rate) / BigInt(meter.n);
    };
    if (gap === 0n) meter.secondSum += square;
    else {
      smooth(meter.secondSum);
      meter.measuredSeconds = Math.min(0xffffffff, meter.measuredSeconds + 1);
      meter.secondSum = square / gap;
      for (let i = 0n; i < min(gap - 1n, BigInt(window)); i++) smooth(meter.secondSum);
    }
  }
  if (meter.secondSum > MAX_U64 || meter.samples === MAX_U64) throw new RangeError("Overflow");
  return { ...meter, prevPrice: price, lastTickAt: now, samples: meter.samples + 1n };
}
