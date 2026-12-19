import type {
  CashJournal,
  Game,
  Leaderboard,
  MarketFeed,
  PlayerStore,
} from "@volgarden/application";

export interface TransactionLink {
  signature: string;
  layer: "base" | "rollup";
}
export interface Device {
  owner: string;
  game: Game;
  journal: CashJournal;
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
  feed: MarketFeed;
  positions: PlayerStore["openPositions"];
  ranks?: Leaderboard;
  device: (create: boolean, sent?: (link: TransactionLink) => void) => Promise<Device | undefined>;
  close: () => void;
}
export class Notice extends Error {}
