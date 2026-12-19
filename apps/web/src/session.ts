import type {
  CashJournal,
  CashState,
  ChainTime,
  Clock,
  Game,
  Leaderboard,
  MarketFeed,
  PlayerStore,
} from "@volgarden/application";

export interface TransactionLink {
  signature: string;
  layer: "base" | "rollup";
}
export interface Problem {
  message: string;
  code?: string;
  retryAt?: number;
}
export interface WithdrawalState extends CashState {
  problem?: Problem;
  payment?: string;
}
export interface Device {
  owner: string;
  game: Game;
  journal: CashJournal;
  findPayment?: (state: WithdrawalState) => Promise<string | undefined>;
  validAddress: (address: string) => boolean;
}
export interface Label {
  program: string;
  market: string;
  bots: { owner: string; name: string }[];
}
export interface Session extends Label {
  mode: "live" | "recorded" | "practice";
  rollupRpc?: string;
  time: ChainTime;
  clock: Clock;
  feed: MarketFeed;
  positions: PlayerStore["openPositions"];
  ranks?: Leaderboard;
  device: (create: boolean, sent?: (link: TransactionLink) => void) => Promise<Device | undefined>;
  close: () => void;
}
export class Notice extends Error {}
export class RetryNotice extends Notice {
  readonly retryAt: number;
  constructor(
    readonly code: "pending" | "network" | "player",
    readonly retryAfterSeconds: number,
  ) {
    const delay = `${retryAfterSeconds} ${retryAfterSeconds === 1 ? "second" : "seconds"}`;
    const messages = {
      pending: `Your request is still being processed. Checking again in ${delay}.`,
      network: `The network isn't responding. Checking again in ${delay}.`,
      player: `We'll check for your player again in ${delay}.`,
    };
    super(messages[code]);
    this.retryAt = Date.now() + retryAfterSeconds * 1000;
  }
}
