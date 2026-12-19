// Dynamically imported only by the Vite development entry and tests.
import {
  type CashState,
  type GameActions,
  GameError,
  Leaderboard,
  type MarketFeed,
  type PlayerStore,
} from "@volgarden/application";
import {
  defaultConfig,
  hasPosition,
  type MarketView,
  positionValue,
  quoteBuy,
  quoteSell,
  SHARE,
  settlement,
} from "@volgarden/domain";
import { emptyPlayer } from "./model";
import { Notice, type Session } from "./session";

const start = 1800000000n;
const k = 14_000_000_000n;
const bots = ["Aster", "Clover", "Sorrel", "Thistle", "Lark", "Sage", "Sloe", "Yarrow"].map(
  (name, i) => ({ name, owner: `practice${i + 1}${name}` }),
);
function makeSamples(strength: number) {
  const checkpoints: MarketView[] = [];
  let price = 15412000000n;
  let changes = 0n;
  let sumSq = 0n;
  const steps = Array.from({ length: 120 }, () => ({ price, sumSq }));
  function tick(index: number): MarketView {
    const s = Math.floor(Math.max(0, index - 1) / 10);
    if (index) {
      const amplitude = 0.23 + 0.77 * Math.sin(index / 87) ** 4;
      const move =
        index % 4 === 0
          ? 0
          : Math.trunc(
              1_500_000 * strength * amplitude * Math.cos(index * 234.71) * Math.sin(index * 34.23),
            );
      if (move !== 0) changes++;
      sumSq += ((BigInt(move) * 1_000_000_000n) / price) ** 2n;
      price += BigInt(move);
      steps[s] = { price, sumSq };
    }
    const time = start + BigInt(Math.floor(index / 10));
    return {
      seasonId: 1n,
      phase: "live",
      openedAt: start,
      lastAt: time,
      bellRequestedAt: 0n,
      treasury: 500000n * SHARE,
      strike: k,
      stormReserve: 3720n * SHARE,
      calmReserve: 6050n * SHARE,
      collateral: 6100n * SHARE,
      openPositions: bots.length,
      sumSq,
      coveredSeconds: index ? s + 1 : 0,
      filled: index ? s + 1 : 0,
      checkpoints: steps.slice(),
      results: [],
      config: defaultConfig,
      meter: {
        prevPrice: price,
        lastTickAt: time,
        publishedAt: time,
        secondClosed: false,
        samples: 3000n + BigInt(index),
        priceChanges: 2131n + changes,
        staleTicks: 0n,
        rate: k,
        secondSum: 0n,
        n: 600,
        measuredSeconds: 600,
      },
      lastTickSlot: BigInt(index) * 10n,
      crank: "practice",
      crankSequence: 1n,
      seasonSamples: BigInt(index),
      bellAttempt: 0n,
    };
  }
  return (index: number) => {
    while (checkpoints.length <= index) checkpoints.push(tick(checkpoints.length));
    return checkpoints[index];
  };
}
export const sample = makeSamples(1);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function fakeSession(mode: string): Session {
  if (mode === "unavailable") throw new Notice("Devnet unavailable");
  const reading =
    mode === "storm" ? makeSamples(2.7) : mode === "still" ? makeSamples(0.22) : sample;
  let index =
    mode === "locked"
      ? 954
      : ["drawing", "result", "void"].includes(mode)
        ? 1200
        : mode === "idle" || mode === "warm"
          ? 0
          : 577;
  let season = 1n;
  let player = emptyPlayer("practicePlayer");
  let where: "rollup" | "base" | "missing" = "missing";
  let saved: CashState | undefined;
  let pool: Partial<MarketView> = {};
  let slot = 0n;
  let backgroundTicks = 0n;
  const garden = bots.map(({ owner }, i) => {
    const amount = BigInt([91, 16, 283, 85, 47, 190, 360, 29][i]) * SHARE;
    return {
      ...emptyPlayer(owner),
      seasonId: season,
      invested: amount / 2n,
      ...(i % 3 === 1 || i === 5 ? { calm: amount } : { storm: amount }),
    };
  });
  const market = (): MarketView => {
    const m = { ...reading(Math.min(index, 1200)), ...pool, seasonId: season };
    if (backgroundTicks) m.meter = { ...m.meter, samples: m.meter.samples + backgroundTicks };
    if (mode === "warm" || mode === "idle")
      return {
        ...m,
        phase: "idle",
        seasonId: 0n,
        stormReserve: 0n,
        calmReserve: 0n,
        meter: { ...m.meter, measuredSeconds: mode === "warm" ? 103 : 600 },
      };
    if (mode === "drawing" || (index >= 1200 && index < 1215)) m.phase = "drawing";
    if (mode === "result" || mode === "void" || index >= 1215) {
      if (mode === "void") m.coveredSeconds = 42;
      const result = settlement(m, 16n);
      const { voidReason } = result;
      if (voidReason !== 0 && voidReason !== 1 && voidReason !== 2) throw Error("Unknown result");
      return {
        ...m,
        phase: "idle",
        stormReserve: 0n,
        calmReserve: 0n,
        results: [
          { ...result, voidReason, seasonId: season, strike: k, openPositions: m.openPositions },
        ],
      };
    }
    return m;
  };
  function openSeason(id: bigint) {
    const result = market().results.find((r) => r.seasonId === player.seasonId);
    if (result && hasPosition(player)) {
      const payout = positionValue(player, result.stormPpm);
      player = {
        ...player,
        storm: 0n,
        calm: 0n,
        balance: player.balance + payout,
        proceeds: player.proceeds + payout,
        pnl: player.pnl + player.proceeds + payout - player.invested,
      };
    }
    season = id;
    backgroundTicks = 0n;
    index = 0;
    mode = "live";
    pool = {};
    for (const bot of garden) bot.seasonId = season;
  }
  const snapshot = () => ({ market: market(), slot: ++slot });
  const feed: MarketFeed = {
    snapshot: async () => snapshot(),
    subscribe(push, status) {
      status("connecting");
      if (mode === "connecting") return () => {};
      status("online");
      push(snapshot());
      if (mode === "lost") {
        status("reconnecting");
        return () => {};
      }
      const timer = setInterval(() => {
        if (!["warm", "idle", "result", "void", "drawing"].includes(mode)) {
          index++;
          if (index > 1200) backgroundTicks++;
          if (index >= 1260) openSeason(season + 1n);
          if (index % 40 === 0 && index < 900) {
            const b = garden[(index / 40) % garden.length];
            b[b.storm ? "storm" : "calm"] += 6n * SHARE;
            pool.calmReserve = market().calmReserve + 3n * SHARE;
          }
        } else {
          backgroundTicks++;
        }
        push(snapshot());
      }, 100);
      return () => clearInterval(timer);
    },
  };
  const store: PlayerStore = {
    locate: async () => (where === "missing" ? { where } : { where, player }),
    tradeState: async () => ({ market: market(), player }),
    openPositions: async () => [...garden, player].filter(hasPosition).map((p) => ({ ...p })),
    leaderboard: async () => [...garden, ...(where === "missing" ? [] : [player])],
  };
  const trade =
    (buy: boolean): GameActions["buy"] =>
    async (_, side, amount, minOut) => {
      if (mode === "refused") throw new GameError("Slippage");
      const m = market();
      const q = (buy ? quoteBuy : quoteSell)(m, player, m.lastAt, side, amount, minOut);
      if (!q.ok) throw new GameError(q.error);
      const { seasonId, out, fee, stormReserve, calmReserve, collateral } = q;
      if (m.phase === "idle") openSeason(seasonId);
      if (player.seasonId !== seasonId) player = { ...player, invested: 0n, proceeds: 0n };
      pool = { stormReserve, calmReserve, collateral };
      player = {
        ...player,
        seasonId,
        [side]: player[side] + (buy ? out : -amount),
        balance: player.balance + (buy ? -amount : out),
        proceeds: player.proceeds + (buy ? 0n : out),
        invested: player.invested + (buy ? amount : 0n),
      };
      return { signature: "practiceTrade", out, fee, seasonId };
    };
  const actions: GameActions = {
    async join() {
      await sleep(120);
      if (mode === "limit") throw new Notice("Join limit reached. Try again in 60 seconds.");
      if (mode === "sponsor") throw new Notice("The sponsor is out of SOL. Try again later.");
      where = "rollup";
    },
    async rejoin() {
      where = "rollup";
    },
    buy: trade(true),
    sell: trade(false),
    async exit(_, save) {
      await save({ signature: "practiceExit", lastValidBlockHeight: 20n });
      where = "base";
    },
    async withdraw(_owner, _dest, amount, save) {
      await save({ signature: "practicePayment", lastValidBlockHeight: 20n });
      player = { ...player, balance: player.balance - amount };
    },
    async status() {
      return "confirmed";
    },
    async harvest() {},
    async ringBell() {},
    async voidSeason() {},
    async repairCrank() {},
    async tickFallback() {},
  };
  const game = { store, actions, clock: { nowMs: () => Number(market().lastAt) * 1000, sleep } };
  return {
    mode: mode === "recorded" ? "recorded" : "practice",
    feed,
    program: "practice",
    market: "practice",
    bots,
    positions: store.openPositions,
    ranks: new Leaderboard(store, new Set(bots.map((b) => b.owner))),
    device: async (create) =>
      create || where !== "missing"
        ? {
            owner: player.owner,
            game,
            validAddress: (value) => value.length >= 32,
            journal: {
              load: () => saved,
              save: (state) => {
                saved = state;
              },
            },
          }
        : undefined,
    close() {},
  };
}
