import {
  BELL_TIMEOUT,
  type MarketView,
  type PlayerView,
  SEASON_SECONDS,
  type Side,
} from "@volgarden/domain";

export interface Snapshot {
  market: MarketView;
  slot: bigint;
}
export type Connection = "connecting" | "online" | "reconnecting" | "closed";
export interface MarketFeed {
  snapshot(): Promise<Snapshot>;
  subscribe(
    onSnapshot: (snapshot: Snapshot) => void,
    onStatus: (status: Connection) => void,
  ): () => void;
}
export type PlayerLocation =
  { where: "rollup" | "base"; player: PlayerView } | { where: "pending" | "missing" };
export interface PlayerStore {
  locate(owner: string, remainingMs?: number): Promise<PlayerLocation>;
  tradeState(owner: string): Promise<{ market: MarketView; player: PlayerView }>;
  openPositions(): Promise<PlayerView[]>;
  leaderboard(): Promise<PlayerView[]>;
}
export interface Fill {
  signature: string;
  seasonId: bigint;
  out: bigint;
  fee: bigint;
}
export interface Pending {
  blockhash?: string;
  signature: string;
  lastValidBlockHeight: bigint;
}
export type BeforeSend = (tx: Pending) => Promise<void>;
export type TxStatus = "pending" | "confirmed" | "failed" | "expired";
// Trade preparation and signing are asynchronous. Run this guard immediately
// before signing and again as the last check before broadcast.
export type TradeGuard = () => Promise<void>;
export interface GameActions {
  join(owner: string): Promise<void>;
  rejoin(owner: string): Promise<void>;
  buy(owner: string, side: Side, amount: bigint, minOut: bigint, check?: TradeGuard): Promise<Fill>;
  sell(
    owner: string,
    side: Side,
    shares: bigint,
    minOut: bigint,
    check?: TradeGuard,
  ): Promise<Fill>;
  harvest(owner: string): Promise<void>;
  ringBell(): Promise<void>;
  voidSeason(): Promise<void>;
  exit(owner: string, save: BeforeSend): Promise<void>;
  validateDestination?(destination: string): Promise<void>;
  withdraw(
    owner: string,
    destination: string,
    amount: bigint,
    save: BeforeSend,
    usedBlockhashes?: readonly string[],
  ): Promise<void>;
  status(layer: "base" | "rollup", tx: Pending, remainingMs?: number): Promise<TxStatus>;
  tickFallback(): Promise<void>;
  repairCrank(): Promise<void>;
}
export interface Clock {
  nowMs(): number;
  elapsedMs?(): number;
  sleep(ms: number): Promise<void>;
}
export interface Random {
  next(): number;
}
export interface Log {
  warn(
    message: string,
    context?: { error: unknown } | { action: "join" | "trade"; seasonId: bigint; error: unknown },
  ): void;
}
export interface Game {
  actions: GameActions;
  store: PlayerStore;
  clock: Clock;
  signal?: { throwIfAborted(): void };
}
export class GameError extends Error {
  readonly code: string;
  constructor(code: string, message = code) {
    super(message);
    this.code = code;
  }
}
export const seconds = (clock: Clock) => BigInt(Math.floor(clock.nowMs() / 1000));

// Repeated reads of an unchanged account do not reset elapsed time. The
// longest useful extrapolation is the lifetime of an unsettled season.
export class ChainTime {
  private at?: bigint;
  private received = 0;
  now(m: MarketView, clock: Clock) {
    const local = clock.elapsedMs?.() ?? clock.nowMs();
    if (this.at !== m.lastAt) {
      this.at = m.lastAt;
      this.received = local;
    }
    const elapsed = Math.floor(Math.max(0, local - this.received) / 1000);
    return this.at + BigInt(Math.min(elapsed, Number(SEASON_SECONDS + BELL_TIMEOUT)));
  }
}
