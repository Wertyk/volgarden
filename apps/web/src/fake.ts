// Dynamically imported only by the Vite development entry and tests.
import {
  type CashState,
  ChainTime,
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
import { Notice, type Session, solUsd } from "./session";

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
  let demo = ["storm-win", "calm-win", "both-win", "loss", "sold"].includes(mode);
  const auditPool = mode === "dual" || mode === "sold";
  let suspended = 0;
  const reading = ["storm", "bell", "main", "first", "storm-win", "both-win", "sold"].includes(mode)
    ? makeSamples(2.7)
    : mode === "still" || demo
      ? makeSamples(0.22)
      : sample;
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
  // Only this scenario survives reloads. Keep the simulated account and the
  // journal separately so a lost response still leaves the real debit to check.
  const storage = mode === "cash" ? sessionStorage : undefined;
  const restore = (name: string) =>
    JSON.parse(storage?.getItem(name) ?? "null", (_, v) =>
      v && typeof v.integer === "string" ? BigInt(v.integer) : v,
    );
  const persist = (name: string, value: unknown) =>
    storage?.setItem(
      name,
      JSON.stringify(value, (_, v) => (typeof v === "bigint" ? { integer: v.toString() } : v)),
    );
  const account = restore("practice:account");
  if (account) ({ where, player } = account);
  const journals = new Map<string, CashState>();
  const saved = restore(`practice:cash:${player.owner}`);
  if (saved) journals.set(player.owner, saved);
  const saveAccount = () => persist("practice:account", { where, player });
  let pool: Partial<MarketView> = auditPool
    ? {
        stormReserve: 1000n * SHARE,
        calmReserve: 1000n * SHARE,
        collateral: 1000n * SHARE,
      }
    : {};
  if (mode === "bell" || mode === "main" || demo) {
    // Arrive just before the close with a position bought earlier in the season.
    index = mode === "main" ? 620 : mode === "sold" ? 865 : 1180;
    season = mode === "bell" ? 4n : 34n;
    where = "rollup";
    const earlier = { ...reading(577), seasonId: season };
    if (auditPool) earlier.config = { ...defaultConfig, feePpm: 20000n };
    const sides =
      mode === "both-win"
        ? (["storm", "calm"] as const)
        : mode === "calm-win"
          ? (["calm"] as const)
          : (["storm"] as const);
    for (const side of sides) {
      const amount = (mode === "sold" ? 250n : demo && !player.invested ? 450n : 50n) * SHARE;
      const buy = quoteBuy({ ...earlier, ...pool }, player, earlier.lastAt, side, amount);
      if (!buy.ok) throw Error(buy.error);
      const { stormReserve, calmReserve, collateral } = buy;
      pool = { stormReserve, calmReserve, collateral };
      player = {
        ...player,
        seasonId: season,
        [side]: buy.out,
        invested: player.invested + amount,
        balance: player.balance - amount,
      };
    }
  }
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
  if (mode === "crowd") {
    for (let i = garden.length; i < 30; i++) {
      garden.push({ ...garden[i % 8], owner: `guest${i.toString().padStart(3, "0")}` });
    }
  }
  if (mode === "main" || mode === "first" || demo) {
    garden.splice(3);
    garden[0].storm = 755n * SHARE;
    garden[1].calm = 165n * SHARE;
    garden[2] = { ...garden[1], owner: "guestPlayer", calm: 95n * SHARE };
  }
  const market = (): MarketView => {
    const m = { ...reading(Math.min(index, 1200)), ...pool, seasonId: season };
    if (auditPool) m.config = { ...defaultConfig, feePpm: 20000n };
    if (mode === "result") m.meter = { ...m.meter, rate: 1724377935n };
    m.openPositions = garden.length + Number(hasPosition(player));
    if (mode === "paused") {
      m.lastAt += 3n + backgroundTicks / 10n;
      m.meter = { ...m.meter, staleTicks: backgroundTicks + 30n };
      return m;
    }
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
    const request = mode === "bell" ? 1204 : 1200;
    const callback = mode === "bell" || demo ? 1225 : 1215;
    if (mode === "drawing" || (index >= request && index < callback)) m.phase = "drawing";
    if (mode === "result" || mode === "void" || index >= callback) {
      if (mode === "void") {
        const before = m.checkpoints[33],
          after = m.checkpoints[81];
        m.checkpoints = m.checkpoints.map((point, i) =>
          i < 34
            ? point
            : i < 82
              ? before
              : {
                  price: point.price - after.price + before.price,
                  sumSq: point.sumSq - after.sumSq + before.sumSq,
                },
        );
        m.sumSq = m.checkpoints[119].sumSq;
        m.meter = { ...m.meter, prevPrice: m.checkpoints[119].price };
        m.coveredSeconds = 72;
        m.seasonSamples = 720n;
      }
      const result = settlement(m, 16n);
      const { voidReason } = result;
      if (voidReason !== 0 && voidReason !== 1 && voidReason !== 2) throw Error("Unknown result");
      return {
        ...m,
        phase: "idle",
        stormReserve: 0n,
        calmReserve: 0n,
        results: [
          {
            ...result,
            voidReason,
            seasonId: season,
            strike: m.strike,
            openPositions: m.openPositions,
          },
        ],
      };
    }
    return m;
  };
  function collect() {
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
      saveAccount();
      return true;
    }
    return false;
  }
  function openSeason(id: bigint) {
    collect();
    season = id;
    backgroundTicks = 0n;
    index = 0;
    mode = "live";
    demo = false;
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
        if (!["warm", "idle", "result", "void", "drawing", "paused"].includes(mode)) {
          index++;
          if (mode === "recovering" && index === 607) {
            session.bots = bots;
            session.botsReady = true;
          }
          if (mode === "sold" && index === 890) {
            // Another tab sells at second 89. This tab next sees the callback.
            void actions.sell(player.owner, "storm", player.storm, 0n);
            index = 1225;
          }
          if (index > 1200) backgroundTicks++;
          if (demo && index === 1260) collect();
          if (index >= (demo ? 1380 : mode === "bell" ? 1325 : 1260)) openSeason(season + 1n);
          if (!auditPool && index % 40 === 0 && index < 900) {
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
    locate: async () => {
      const stage = journals.get(player.owner)?.stage;
      if (storage && (stage === "harvest" || stage === "waiting")) await sleep(1500);
      return where === "missing" ? { where } : { where, player };
    },
    tradeState: async () => ({ market: market(), player }),
    openPositions: async () => [...garden, player].filter(hasPosition).map((p) => ({ ...p })),
    leaderboard: async () => [...garden, ...(where === "missing" ? [] : [player])],
  };
  const trade =
    (buy: boolean): GameActions["buy"] =>
    async (_, side, amount, minOut, check) => {
      if (mode === "expired") {
        suspended += 34000;
        await check?.();
      }
      if (mode === "late-fill") openSeason(season + 1n);
      if (mode === "refused") {
        // A bot trades first. The same quote check as in a normal trade
        // decides whether the player's submitted minimum still holds.
        const m = market();
        const bot = garden.find((p) => p[side] > 0n);
        if (!bot) throw Error("Missing practice bot");
        const order = quoteBuy(m, bot, m.lastAt, side, bot.balance);
        if (!order.ok) throw Error(order.error);
        const { stormReserve, calmReserve, collateral } = order;
        pool = { stormReserve, calmReserve, collateral };
        bot[side] += order.out;
        bot.invested += bot.balance;
        bot.balance = 0n;
        mode = "live";
      }
      const m = market();
      const q = (buy ? quoteBuy : quoteSell)(m, player, m.lastAt, side, amount, minOut);
      if (!q.ok) throw new GameError(q.error);
      const { seasonId, out, fee, stormReserve, calmReserve, collateral } = q;
      if (m.phase === "idle") openSeason(seasonId);
      if (player.seasonId !== seasonId) player = { ...player, invested: 0n, proceeds: 0n };
      pool = { stormReserve, calmReserve, collateral, strike: q.strike };
      player = {
        ...player,
        seasonId,
        [side]: player[side] + (buy ? out : -amount),
        balance: player.balance + (buy ? -amount : out),
        proceeds: player.proceeds + (buy ? 0n : out),
        invested: player.invested + (buy ? amount : 0n),
      };
      saveAccount();
      return { signature: "practiceTrade", out, fee, seasonId };
    };
  const actions: GameActions = {
    async join() {
      await sleep(120);
      if (mode === "limit")
        throw new GameError("limit", "Join limit reached. Try again in 60 seconds.");
      if (mode === "sponsor")
        throw new GameError("sponsor", "The sponsor is out of SOL. Try again later.");
      where = "rollup";
      saveAccount();
    },
    async rejoin() {
      if (mode === "return-failed") {
        mode = "live";
        throw new GameError("sponsor", "The sponsor is out of SOL. Try again later.");
      }
      if (storage) await sleep(1500);
      where = "rollup";
      saveAccount();
    },
    buy: trade(true),
    sell: trade(false),
    async exit(_, save) {
      await save({ signature: "practiceExit", lastValidBlockHeight: 20n });
      where = "base";
      saveAccount();
      if (storage) await sleep(1500);
    },
    async withdraw(_owner, _dest, amount, save) {
      await save({ signature: "practicePayment", lastValidBlockHeight: 20n });
      player = { ...player, balance: player.balance - amount };
      saveAccount();
      if (storage) await sleep(1500);
    },
    async status() {
      return "confirmed";
    },
    async harvest() {
      if (!collect()) throw new GameError("ResultMissing");
    },
    async ringBell() {},
    async voidSeason() {},
    async repairCrank() {},
    async tickFallback() {},
  };
  const game = {
    store,
    actions,
    clock: { nowMs: () => Number(market().lastAt) * 1000 + suspended, sleep },
  };
  const session: Session = {
    time: new ChainTime(),
    clock: game.clock,
    mode: mode === "recorded" ? "recorded" : "practice",
    feedAddress: solUsd,
    feed,
    program: "practice",
    market: "practice",
    botsReady: mode !== "recovering",
    bots: mode === "recovering" ? [] : bots,
    positions: store.openPositions,
    ranks: new Leaderboard(store, new Set(bots.map((b) => b.owner))),
    device: async (create) => {
      if (!create && where === "missing") return;
      if (typeof create === "object" && player.owner === create.replace) {
        player = emptyPlayer(crypto.randomUUID());
        where = "missing";
        saveAccount();
      }
      const { owner } = player;
      return {
        owner,
        game,
        validAddress: (value) => value.length >= 32,
        journal: {
          load: () => journals.get(owner),
          save: (state) => {
            journals.set(owner, state);
            persist(`practice:cash:${owner}`, state);
          },
        },
      };
    },
    close() {},
  };
  return session;
}
