import type { MarketView, PlayerView, Side } from "@volgarden/domain";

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
  locate(owner: string): Promise<PlayerLocation>;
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
  signature: string;
  lastValidBlockHeight: bigint;
}
export type BeforeSend = (tx: Pending) => Promise<void>;
export type TxStatus = "pending" | "confirmed" | "failed" | "expired";
export interface GameActions {
  join(owner: string): Promise<void>;
  rejoin(owner: string): Promise<void>;
  buy(owner: string, side: Side, amount: bigint, minOut: bigint): Promise<Fill>;
  sell(owner: string, side: Side, shares: bigint, minOut: bigint): Promise<Fill>;
  harvest(owner: string): Promise<void>;
  ringBell(): Promise<void>;
  voidSeason(): Promise<void>;
  exit(owner: string, save: BeforeSend): Promise<void>;
  withdraw(owner: string, destination: string, amount: bigint, save: BeforeSend): Promise<void>;
  status(layer: "base" | "rollup", tx: Pending): Promise<TxStatus>;
  tickFallback(): Promise<void>;
  repairCrank(): Promise<void>;
}
export interface Clock {
  nowMs(): number;
  sleep(ms: number): Promise<void>;
}
export interface Random {
  next(): number;
}
export interface Log {
  warn(
    message: string,
    context?: { action: "join" | "trade"; seasonId: bigint; error: unknown },
  ): void;
}
export interface Game {
  actions: GameActions;
  store: PlayerStore;
  clock: Clock;
}
export class GameError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}
export const seconds = (clock: Clock) => BigInt(Math.floor(clock.nowMs() / 1000));
