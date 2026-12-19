import {
  hasPosition,
  type MarketView,
  type PlayerView,
  quoteBuy,
  quoteSell,
  SHARE,
  type Side,
  stormPricePpm,
} from "@volgarden/domain";
import { market, player } from "../../domain/test/fixtures";
import {
  Breeze,
  Contrarian,
  type GameActions,
  Meteorologist,
  Momentum,
  type Random,
  RunBots,
} from "../src";

export const roster = Object.entries({ Breeze, Momentum, Contrarian, Meteorologist }).map(
  ([owner, strategy]) => ({ owner, strategy }),
);

export function seeded(seed: number): Random {
  return {
    next: () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    },
  };
}

type Trade = {
  at: number;
  owner: string;
  side: Side;
  kind: "buy" | "sell";
  amount: bigint;
  collateral: bigint;
  price: bigint;
};

export function season(
  random: Random,
  seed = 1000n * SHARE,
  balances: Record<string, bigint> = {},
) {
  let ms = 0;
  let m: MarketView = {
    ...market,
    config: { ...market.config, seedMax: seed },
    collateral: seed,
    stormReserve: seed,
    calmReserve: seed,
  };
  const players = roster.map(
    ({ owner }): PlayerView => ({ ...player, owner, balance: balances[owner] ?? player.balance }),
  );
  const trades: Trade[] = [];
  const get = (owner: string) => {
    const p = players.find((p) => p.owner === owner);
    if (!p) throw Error("Unknown bot");
    return p;
  };
  function order(kind: "buy" | "sell"): GameActions["buy"] {
    return async (owner, side, amount, minOut) => {
      const p = get(owner);
      const q = (kind === "buy" ? quoteBuy : quoteSell)(m, p, m.lastAt, side, amount, minOut);
      if (!q.ok) throw Error(q.error);
      const before = hasPosition(p);
      p.seasonId = q.seasonId;
      if (kind === "buy") {
        p.balance -= amount;
        p.invested += amount;
        p[side] += q.out;
      } else {
        p.balance += q.out;
        p.proceeds += q.out;
        p[side] -= amount;
      }
      const collateral = m.collateral;
      m = {
        ...m,
        stormReserve: q.stormReserve,
        calmReserve: q.calmReserve,
        collateral: q.collateral,
        treasury: m.treasury + q.fee,
        openPositions: m.openPositions + Number(hasPosition(p)) - Number(before),
      };
      trades.push({ at: ms, owner, kind, side, amount, collateral, price: stormPricePpm(m) });
      return { ...q, signature: String(trades.length) };
    };
  }
  const unused = async (): Promise<never> => {
    throw Error("Unexpected action");
  };
  const actions: GameActions = {
    buy: order("buy"),
    sell: order("sell"),
    join: unused,
    rejoin: unused,
    exit: unused,
    withdraw: unused,
    status: unused,
    harvest: unused,
    ringBell: unused,
    voidSeason: unused,
    repairCrank: unused,
    tickFallback: unused,
  };
  const bots = new RunBots(
    {
      random,
      clock: { nowMs: () => 100000 + ms, sleep: unused },
      store: {
        leaderboard: async () => players,
        tradeState: async (owner) => ({ market: m, player: get(owner) }),
        locate: unused,
        openPositions: unused,
      },
      actions,
      log: {
        warn: (message) => {
          throw Error(message);
        },
      },
    },
    roster,
  );
  return {
    players,
    trades,
    get market() {
      return m;
    },
    async step(time: number, patch: Partial<MarketView> = {}) {
      ms = time;
      m = { ...m, lastAt: m.openedAt + BigInt(Math.floor(time / 1000)), ...patch };
      const outcome = await bots.step(m, 1);
      if (outcome && !outcome.ok) throw Error(outcome.error);
    },
  };
}
