export type Side = "storm" | "calm";
export interface PlayerView {
  owner: string;
  balance: bigint;
  seasonId: bigint;
  storm: bigint;
  calm: bigint;
  invested: bigint;
  proceeds: bigint;
  pnl: bigint;
  seasonsPlayed: bigint;
  bestSeason: bigint;
  realized: bigint;
  priorBest: bigint;
}
export interface SeasonResultView {
  seasonId: bigint;
  stormPpm: bigint;
  escrow: bigint;
  openPositions: number;
  rate: bigint;
  strike: bigint;
  bell: number;
  void: boolean;
  voidReason: 0 | 1 | 2;
}
export interface MarketView {
  phase: "idle" | "live" | "drawing";
  seasonId: bigint;
  openedAt: bigint;
  lastAt: bigint;
  bellRequestedAt: bigint;
  treasury: bigint;
  strike: bigint;
  stormReserve: bigint;
  calmReserve: bigint;
  collateral: bigint;
  openPositions: number;
  sumSq: bigint;
  coveredSeconds: number;
  filled: number;
  checkpoints: readonly { price: bigint; sumSq: bigint }[];
  results: readonly SeasonResultView[];
  config: { feePpm: bigint; seedMax: bigint; strikeMulPpm: bigint; rateWindow: number };
  meter: {
    prevPrice: bigint;
    lastTickAt: bigint;
    publishedAt: bigint;
    secondClosed: boolean;
    samples: bigint;
    priceChanges: bigint;
    staleTicks: bigint;
    rate: bigint;
    secondSum: bigint;
    n: number;
    measuredSeconds: number;
  };
  lastTickSlot: bigint;
  crank: string | null;
  crankSequence: bigint;
  seasonSamples: bigint;
  bellAttempt: bigint;
}
export const PPM = 1_000_000n;
export const SHARE = 1_000_000n;
export const MIN_TRADE = SHARE / 100n;
export const TRADE_SECONDS = 90n;
export const SEASON_SECONDS = 120n;
export const BELL_RETRY = 15n;
export const BELL_TIMEOUT = 600n;
export const MAX_CLOCK_SKEW = 2n;
export const MAX_PRICE_AGE = 5n;
export const WARMUP_SECONDS = 300;
export const MAX_U64 = (1n << 64n) - 1n;
export const defaultConfig: MarketView["config"] = {
  feePpm: 10_000n,
  seedMax: 5000n * SHARE,
  strikeMulPpm: PPM,
  rateWindow: 600,
};
export const min = (a: bigint, b: bigint) => (a < b ? a : b);
export const max = (a: bigint, b: bigint) => (a > b ? a : b);
export function hasPosition(p: PlayerView) {
  return p.storm !== 0n || p.calm !== 0n;
}
