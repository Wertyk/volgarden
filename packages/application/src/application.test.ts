import { quoteBuy, quoteSell, SHARE } from "@volgarden/domain";
import { expect, it, vi } from "vitest";
import { market, player, result } from "../../domain/test/fixtures";
import {
  Breeze,
  CashOut,
  type CashState,
  type Clock,
  Contrarian,
  type GameActions,
  GameError,
  JoinGame,
  Leaderboard,
  Meteorologist,
  Momentum,
  PlaceTrade,
  type PlayerLocation,
  type PlayerStore,
  RunBots,
  RunGarden,
  RunKeeper,
} from "./index";

function fake() {
  let time = 100000;
  const clock: Clock = {
    nowMs: () => time,
    sleep: async (ms) => {
      time += ms;
    },
  };
  let location: PlayerLocation = { where: "rollup", player };
  const store: PlayerStore = {
    locate: async () => location,
    openPositions: async () => [],
    leaderboard: async () => [],
    tradeState: async () => ({ market, player }),
  };
  const noop = async () => {};
  const fill = async () => ({ out: 12345n, fee: 10n, signature: "filled", seasonId: 1n });
  const actions: GameActions = {
    join: vi.fn(noop),
    rejoin: vi.fn(noop),
    exit: vi.fn(noop),
    withdraw: vi.fn(noop),
    harvest: vi.fn(noop),
    buy: vi.fn(fill),
    sell: vi.fn(fill),
    ringBell: vi.fn(noop),
    voidSeason: vi.fn(noop),
    repairCrank: vi.fn(noop),
    tickFallback: vi.fn(noop),
    status: async () => "confirmed",
  };
  return {
    clock,
    store,
    actions,
    at: (l: PlayerLocation) => {
      location = l;
    },
    advance: (ms: number) => {
      time += ms;
    },
    log: { warn: vi.fn() },
  };
}
it("joins once and reports progress until delegation is usable", async () => {
  const f = fake();
  f.at({ where: "missing" });
  const join = new JoinGame(f);
  const progress: string[] = [];
  let polls = 0;
  f.store.locate = async () =>
    ++polls === 1
      ? { where: "missing" }
      : polls < 4
        ? { where: "pending" }
        : { where: "rollup", player };
  const first = join.run("alice", (s) => progress.push(s));
  await Promise.all([first, join.run("alice")]);
  expect(await join.run("alice")).toEqual(player);
  expect(progress).toEqual(["checking", "joining", "waiting", "ready"]);
  expect(f.actions.join).toHaveBeenCalledTimes(1);
  expect(f.clock.nowMs()).toBeGreaterThan(100000);
});
it("rejoins a base player and bounds the wait", async () => {
  const f = fake();
  f.at({ where: "base", player });
  await expect(new JoinGame(f).run("alice")).rejects.toThrow(/timed out/i);
  expect(f.actions.rejoin).toHaveBeenCalledOnce();
  expect(f.actions.join).not.toHaveBeenCalled();
});

it.each(["missing", "base"] as const)(
  "survives one failed read while waiting for the rollup from %s",
  async (where) => {
    const game = fake();
    const locate = vi
      .spyOn(game.store, "locate")
      .mockResolvedValueOnce(where === "missing" ? { where } : { where, player })
      .mockResolvedValueOnce({ where: "pending" })
      .mockRejectedValueOnce(Error("RPC timed out"));
    expect(await new JoinGame(game).run("a")).toBe(player);
    expect(locate).toHaveBeenCalledTimes(4);
    expect(game.actions.join).toHaveBeenCalledTimes(where === "missing" ? 1 : 0);
    expect(game.actions.rejoin).toHaveBeenCalledTimes(where === "base" ? 1 : 0);
  },
);

it("retries the first lookup twice with a pause and never retries a send", async () => {
  const game = fake();
  const locate = vi
    .spyOn(game.store, "locate")
    .mockRejectedValueOnce(Error("offline"))
    .mockRejectedValueOnce(Error("timeout"))
    .mockResolvedValueOnce({ where: "missing" });
  const lost = Error("lost reply");
  vi.mocked(game.actions.join).mockRejectedValueOnce(lost);
  await expect(new JoinGame(game).run("a")).rejects.toBe(lost);
  expect(locate).toHaveBeenCalledTimes(3);
  expect(game.clock.nowMs()).toBeGreaterThan(100000);
  expect(game.clock.nowMs()).toBeLessThan(102000);
  expect(game.actions.join).toHaveBeenCalledOnce();
});

it("stops immediately on a definite error both before and during the wait", async () => {
  const game = fake();
  const error = new GameError("InvalidPlayer");
  const locate = vi.spyOn(game.store, "locate").mockRejectedValue(error);
  const join = new JoinGame(game);
  await expect(join.run("a")).rejects.toBe(error);
  locate.mockResolvedValueOnce({ where: "pending" });
  await expect(join.run("a")).rejects.toBe(error);
  expect(locate).toHaveBeenCalledTimes(3);
  expect(game.clock.nowMs()).toBe(100000);
});

it("reports the last read failure at the deadline even after more pending polls", async () => {
  const game = fake();
  game.at({ where: "pending" });
  const last = Error("second failure");
  vi.spyOn(game.store, "locate")
    .mockResolvedValueOnce({ where: "missing" })
    .mockRejectedValueOnce(Error("first failure"))
    .mockRejectedValueOnce(last);
  await expect(new JoinGame(game).run("a")).rejects.toBe(last);
  expect(game.clock.nowMs()).toBe(160000);
  expect(game.actions.join).toHaveBeenCalledOnce();
});

it("limits the last lookup to the time remaining in the join wait", async () => {
  const game = fake();
  const locate = vi
    .spyOn(game.store, "locate")
    .mockResolvedValueOnce({ where: "pending" })
    .mockImplementationOnce(async () => {
      game.advance(59000);
      return { where: "pending" };
    })
    .mockResolvedValue({ where: "pending" });
  await expect(new JoinGame(game).run("a")).rejects.toThrow(/timed out/);
  expect(locate).toHaveBeenLastCalledWith("a", 500);
  expect(game.clock.nowMs()).toBe(160000);
});

it("retries a fresh quote twice without repeating a buy with an unknown outcome", async () => {
  const game = fake();
  const read = vi
    .spyOn(game.store, "tradeState")
    .mockRejectedValueOnce(Error("offline"))
    .mockRejectedValueOnce(Error("timeout"));
  const lost = Error("lost reply");
  vi.mocked(game.actions.buy).mockRejectedValueOnce(lost);
  const intent = { kind: "buy", side: "calm", amount: SHARE } as const;
  await expect(new PlaceTrade(game).run("a", intent, 0n)).rejects.toBe(lost);
  expect(read).toHaveBeenCalledTimes(3);
  expect(game.actions.buy).toHaveBeenCalledOnce();
});

it("quotes fresh state, protects the limit and returns the event fill", async () => {
  const f = fake();
  const trade = new PlaceTrade(f);
  const q = quoteBuy(market, player, 100n, "calm", SHARE);
  if (!q.ok) throw Error(q.error);
  const intent = { kind: "buy", side: "calm", amount: SHARE } as const;
  expect(await trade.run("alice", intent, 5000n)).toMatchObject({
    ok: true,
    out: 12345n,
    fee: 10n,
  });
  expect(f.actions.buy).toHaveBeenCalledWith(
    "alice",
    "calm",
    SHARE,
    (q.out * 995000n) / 1000000n,
    expect.any(Function),
  );
  expect(await trade.run("alice", { ...intent, kind: "sell" }, 0n)).toMatchObject({
    ok: false,
    error: "NoPosition",
    message: expect.stringMatching(/shares/i),
  });
  expect(f.actions.sell).not.toHaveBeenCalled();
  f.actions.buy = async () => {
    throw new GameError("Slippage");
  };
  expect(await trade.run("alice", intent, 0n)).toMatchObject({
    ok: false,
    error: "Slippage",
    message: expect.stringMatching(/price/i),
  });
});

it.each(["harvest", "exit", "withdraw", "rejoin"])(
  "resumes a reload during %s without duplicate withdrawals",
  async (stop) => {
    const f = fake();
    f.at({ where: "rollup", player: { ...player, storm: 2n, seasonId: 1n } });
    let saved: CashState | undefined;
    const journal = {
      load: () => saved,
      save: (state: CashState) => {
        saved = state;
      },
    };
    const request = {
      id: "intent-1",
      owner: "alice",
      destination: "bob",
      amount: SHARE,
      rejoin: true,
    };
    const calls: string[] = [];
    const record = (name: string) => {
      calls.push(name);
      if (name === stop) throw Error("reload");
    };
    f.actions.harvest = async () => {
      f.at({ where: "rollup", player });
      record("harvest");
    };
    f.actions.exit = async (_, save) => {
      await save({ signature: "exit", lastValidBlockHeight: 1n });
      f.at({ where: "base", player });
      record("exit");
    };
    f.actions.withdraw = async (_, to, amount, save) => {
      expect([to, amount]).toEqual(["bob", SHARE]);
      await save({ signature: "payment", lastValidBlockHeight: 2n });
      f.at({ where: "base", player: { ...player, balance: player.balance - SHARE } });
      record("withdraw");
    };
    f.actions.rejoin = async () => {
      f.at({ where: "rollup", player });
      record("rejoin");
    };
    await expect(new CashOut(f, journal).run(request)).rejects.toThrow("reload");
    await new CashOut(f, journal).run(request);
    await new CashOut(f, journal).run(request);
    expect(calls).toEqual(["harvest", "exit", "withdraw", "rejoin"]);
    expect(saved?.stage).toBe("done");
  },
);

it("waits for a pending exit and never retries an unresolved payment", async () => {
  const f = fake();
  f.at({ where: "pending" });
  const request = { id: "a", owner: "alice", destination: "bob", amount: SHARE, rejoin: false };
  let saved: CashState = {
    ...request,
    stage: "withdraw",
    pending: { signature: "unknown", lastValidBlockHeight: 50n },
  };
  f.actions.status = async () => "pending";
  await expect(
    new CashOut(f, {
      load: () => saved,
      save: (s) => {
        saved = s;
      },
    }).run(request),
  ).rejects.toThrow(/timed out/i);
  expect(f.actions.withdraw).not.toHaveBeenCalled();
  expect(f.actions.exit).not.toHaveBeenCalled();
});

it("rings once, waits 15 seconds, voids relative to opening and repairs a silent crank", async () => {
  const f = fake();
  const k = new RunKeeper(f);
  const s = { market, slot: 1099n };
  expect(await k.step(s)).toBe("idle");
  f.advance(120000);
  await Promise.all([k.step(s), k.step(s)]);
  expect(f.actions.ringBell).toHaveBeenCalledOnce();
  const drawing = {
    ...s,
    market: { ...market, lastAt: 234n, phase: "drawing" as const, bellRequestedAt: 220n },
  };
  f.advance(14999);
  expect(await k.step(drawing)).toBe("idle");
  f.advance(1);
  expect(
    await new RunKeeper(f).step({ ...drawing, market: { ...drawing.market, lastAt: 235n } }),
  ).toBe("retry");
  f.advance(585000);
  expect(
    await k.step({
      ...drawing,
      market: { ...drawing.market, lastAt: 820n, bellRequestedAt: 819n },
    }),
  ).toBe("void");
  expect(await k.step({ ...s, market: { ...market, phase: "idle" }, slot: 1100n })).toBe("repair");
  expect(f.actions.repairCrank).toHaveBeenCalledOnce();
});
it("voids a live season without any successful request at the same deadline", async () => {
  const f = fake();
  const k = new RunKeeper(f);
  await k.step({ market, slot: 1000n });
  f.advance(719000);
  expect(await k.step({ market, slot: 1000n })).toBe("ring");
  expect(await k.step({ market: { ...market, lastAt: 820n }, slot: 1000n })).toBe("void");
  f.advance(1000);
  expect(await k.step({ market: { ...market, lastAt: 820n }, slot: 1000n })).toBe("void");
  expect(f.actions.ringBell).toHaveBeenCalledOnce();
});
it("harvests prior seasons only, backs off after a failure", async () => {
  const f = fake();
  const k = new RunKeeper(f);
  f.store.openPositions = async () =>
    ["alice", "bob", "eve"].map((owner, i) => ({
      ...player,
      owner,
      storm: 1n,
      seasonId: i === 2 ? 2n : 1n,
    }));
  const s = { market: { ...market, seasonId: 2n, results: [result] }, slot: 1000n };
  expect(await k.step(s)).toBe("harvest");
  expect(f.actions.harvest).toHaveBeenCalledTimes(2);
  expect(f.actions.harvest).not.toHaveBeenCalledWith("eve");
  f.store.openPositions = async () => {
    throw Error("offline");
  };
  expect(await k.step(s)).toBe("error");
  expect(await k.step(s)).toBe("backoff");
  f.advance(60000);
  expect(await k.step(s)).toBe("error");
});

const random = { next: () => 0.1 };
it("strategies use the market, available inventory and forecast", () => {
  const hot = { ...market, stormReserve: market.stormReserve / 2n, openPositions: 1 };
  expect(Breeze(market, player, random)).toMatchObject({ kind: "buy" });
  expect(Momentum(hot, player, random)).toMatchObject({ side: "storm" });
  expect(Contrarian(hot, { ...player, storm: 100n * SHARE, seasonId: 1n }, random)).toMatchObject({
    kind: "sell",
    side: "storm",
  });
  expect(Meteorologist({ ...market, sumSq: 10n ** 12n }, player, random)).toMatchObject({
    kind: "buy",
    side: "storm",
  });
});
it("bots require visitors, an idle delay and cooldown, and share a season cap", async () => {
  const f = fake();
  const idle = {
    ...market,
    phase: "idle" as const,
    lastAt: 110n,
    meter: { ...market.meter, lastTickAt: 110n, publishedAt: 110n },
  };
  const bots = new RunBots({ ...f, random }, [
    { owner: "alice", strategy: Breeze },
    { owner: "bob", strategy: Momentum },
  ]);
  f.store.tradeState = async () => ({ market: idle, player });
  f.store.leaderboard = async () => [player];
  await bots.step(idle, 0);
  f.advance(10000);
  await bots.step(idle, 1);
  expect(f.actions.buy).not.toHaveBeenCalled();
  f.advance(4000);
  idle.lastAt = idle.meter.lastTickAt = idle.meter.publishedAt = 114n;
  await bots.step(idle, 1);
  await bots.step(idle, 1);
  expect(f.actions.buy).toHaveBeenCalledOnce();
  f.advance(9000);
  f.store.leaderboard = async () => [
    player,
    { ...player, owner: "bob", seasonId: 1n, invested: 3000n * SHARE },
  ];
  f.store.tradeState = async () => ({ market, player });
  await bots.step(market, 1);
  expect(f.actions.buy).toHaveBeenCalledOnce();
});
it("ranks season and lifetime without counting booked profit twice", async () => {
  const f = fake();
  f.store.leaderboard = async () => [
    { ...player, seasonId: 1n, pnl: 100n, proceeds: 60n, realized: 60n, storm: 20n },
    { ...player, owner: "bot", seasonId: 1n, pnl: 80n, proceeds: 80n, realized: 80n },
  ];
  const board = await new Leaderboard(f.store, new Set(["bot"])).run(market);
  expect(board.season[0]).toMatchObject({ owner: "bot", bot: true, seasonPnl: 80n });
  expect(board.total[0]).toMatchObject({
    owner: "alice",
    bot: false,
    totalPnl: 110n,
    seasonPnl: 70n,
  });
});

it("does not reopen from an old live snapshot when the season just settled", async () => {
  const f = fake();
  f.store.leaderboard = async () => [player];
  f.store.tradeState = async () => ({ market: { ...market, phase: "idle" }, player });
  const bots = new RunBots({ ...f, random }, [{ owner: player.owner, strategy: Breeze }]);
  await bots.step(market, 1);
  expect(f.actions.buy).not.toHaveBeenCalled();
});

it("keeps a withdrawal pending when history is unavailable and the balance has changed", async () => {
  const f = fake();
  const request = { id: "cash", owner: "alice", destination: "bob", amount: SHARE, rejoin: false };
  f.at({ where: "base", player });
  let state: CashState | undefined;
  const journal = {
    load: () => state,
    save: (s: CashState) => {
      state = s;
    },
  };
  f.actions.withdraw = async (_, __, ___, save) => {
    await save({ signature: "sent", lastValidBlockHeight: 2n });
    f.at({ where: "base", player: { ...player, balance: player.balance - SHARE } });
    throw Error("offline");
  };
  await expect(new CashOut(f, journal).run(request)).rejects.toThrow("offline");
  f.actions.status = async () => "expired";
  f.actions.withdraw = vi.fn(async () => {});
  await expect(new CashOut(f, journal).run(request)).rejects.toThrow(/balance changed/i);
  expect(f.actions.withdraw).not.toHaveBeenCalled();
  expect(state?.pending?.signature).toBe("sent");
});

it("waits for the base balance after exit and skips rejoin when requested", async () => {
  const f = fake();
  let reads = 0;
  f.store.locate = async () =>
    ++reads === 1
      ? { where: "rollup", player }
      : reads <= 4
        ? { where: "pending" }
        : { where: "base", player };
  const result = await new CashOut(f, { load: () => undefined, save: () => {} }).run({
    id: "one",
    owner: "alice",
    destination: "bob",
    amount: SHARE,
    rejoin: false,
  });
  expect(result.stage).toBe("done");
  expect(f.actions.withdraw).toHaveBeenCalledOnce();
  expect(f.actions.rejoin).not.toHaveBeenCalled();
  expect(f.clock.nowMs()).toBe(101500);
});

it("cancels a bot opening if the last visitor leaves during the fresh quote", async () => {
  const f = fake();
  const idle = { ...market, phase: "idle" as const };
  const bots = new RunBots({ ...f, random }, [{ owner: player.owner, strategy: Breeze }]);
  f.store.leaderboard = async () => [player];
  f.store.tradeState = async () => {
    await bots.step(idle, 0);
    return { market: idle, player };
  };
  await bots.step(idle, 1);
  f.advance(4000);
  await bots.step(idle, 1);
  expect(f.actions.buy).not.toHaveBeenCalled();
});

it("derives replacements from chain balances, keeps unharvested bots and joins only missing owners", async () => {
  const f = fake();
  const joined = new Set<string>();
  const join = vi.fn(async (owner: string) => {
    joined.add(owner);
  });
  f.store.locate = async (owner) => {
    if (owner === "Breeze-0")
      return { where: "rollup", player: { ...player, owner, balance: SHARE, seasonsPlayed: 1n } };
    if (owner === "Momentum-0")
      return { where: "rollup", player: { ...player, owner, storm: 1n, balance: 0n } };
    if (joined.has(owner)) return { where: "rollup", player: { ...player, owner } };
    return { where: "missing" };
  };
  const start = () =>
    RunGarden.create({
      ...f,
      random,
      derive: async (name, index) => `${name}-${index}`,
      join,
      changed: () => {},
    });
  for (let i = 0; i < 2; i++) {
    const garden = await start();
    const snapshot = { market, slot: 1000n };
    await garden.step(snapshot);
    expect(join).toHaveBeenCalledTimes(i * 3);
    garden.visitors(1);
    await garden.step(snapshot);
    expect(garden.labels()).toEqual(
      expect.arrayContaining([
        { name: "Breeze", owner: "Breeze-0" },
        { name: "Breeze", owner: "Breeze-1" },
        { name: "Momentum", owner: "Momentum-0" },
      ]),
    );
    expect(join).toHaveBeenCalledTimes(3);
  }
});
it("trades smaller, cancels on disconnect and prioritizes overdue harvest on wake", async () => {
  const f = fake();
  const me = { ...player, owner: "Breeze-0", balance: 55n * SHARE };
  f.store.locate = async (owner) =>
    owner.endsWith("-1") ? { where: "missing" } : { where: "rollup", player: { ...me, owner } };
  f.store.leaderboard = async () => [me];
  f.store.openPositions = async () => [{ ...me, seasonId: 1n, storm: 1n }];
  f.store.tradeState = async () => ({ market, player: me });
  const garden = await RunGarden.create({
    ...f,
    random: { next: () => 0.15 },
    derive: async (name, index) => `${name}-${index}`,
    join: vi.fn(),
    changed: () => {},
  });
  garden.visitors(1);
  await garden.step({ market: { ...market, phase: "idle", results: [result] }, slot: 1000n });
  expect(f.actions.harvest).toHaveBeenCalledOnce();
  expect(f.actions.buy).not.toHaveBeenCalled();
  const snapshot = { market, slot: 1000n };
  await garden.step(snapshot);
  await garden.step(snapshot);
  expect(f.actions.buy).toHaveBeenCalledWith(
    me.owner,
    "storm",
    me.balance,
    expect.any(BigInt),
    expect.any(Function),
  );
  f.advance(3000);
  f.store.tradeState = async () => {
    garden.visitors(0);
    return { market: { ...market, lastAt: 103n }, player: me };
  };
  await garden.step(snapshot);
  await garden.step(snapshot);
  expect(f.actions.buy).toHaveBeenCalledOnce();
});

it("spreads joins and stops scheduling them after the last visitor leaves", async () => {
  const f = fake();
  f.at({ where: "missing" });
  const times: number[] = [];
  const garden = await RunGarden.create({
    ...f,
    random,
    derive: async (name) => name,
    join: async () => {
      times.push(f.clock.nowMs());
    },
    changed: () => {},
  });
  garden.visitors(1);
  await garden.step({ market, slot: 1000n });
  expect(times).toHaveLength(4);
  for (let i = 1; i < times.length; i++)
    expect(times[i] - times[i - 1]).toBeGreaterThanOrEqual(500);
  f.advance(15001);
  f.clock.sleep = async () => garden.visitors(0);
  await garden.step({ market, slot: 1000n });
  expect(times.length).toBeLessThanOrEqual(5);
});

it.each(["storm", "calm"] as const)(
  "backs off only the human's side after a %s purchase",
  async (side) => {
    const f = fake();
    const q = quoteBuy(market, player, 100n, side, SHARE);
    if (!q.ok) throw Error(q.error);
    const after = { ...market, ...q, openPositions: 1 };
    f.store.leaderboard = async () => [player];
    f.store.tradeState = async () => ({ market: after, player });
    const bots = new RunBots({ ...f, random }, [{ owner: player.owner, strategy: Breeze }]);
    await bots.step(market, 0);
    await bots.step(after, 1);
    f.advance(1999);
    await bots.step(after, 1);
    expect(f.actions.buy).toHaveBeenCalledTimes(side === "storm" ? 0 : 1);
    f.advance(4001);
    await bots.step(after, 1);
    expect(f.actions.buy).toHaveBeenCalledTimes(side === "storm" ? 1 : 2);
  },
);

it("blocks a same-side fill first seen in the fresh quote", async () => {
  const f = fake();
  const q = quoteBuy(market, player, 100n, "storm", SHARE);
  if (!q.ok) throw Error(q.error);
  f.store.leaderboard = async () => [player];
  f.store.tradeState = async () => ({ market: { ...market, ...q }, player });
  const bots = new RunBots({ ...f, random }, [{ owner: player.owner, strategy: Breeze }]);
  await bots.step(market, 1);
  expect(f.actions.buy).not.toHaveBeenCalled();
});

it("observes a human sale between bot turns even when the seller closes out", async () => {
  const f = fake();
  const buy = quoteBuy(market, player, 100n, "storm", 100n * SHARE);
  if (!buy.ok) throw Error(buy.error);
  const before = { ...market, ...buy, openPositions: 1 };
  const sale = quoteSell(
    before,
    { ...player, seasonId: 1n, storm: buy.out },
    101n,
    "storm",
    buy.out,
  );
  if (!sale.ok) throw Error(sale.error);
  const after = { ...market, ...sale, lastAt: 101n };
  f.store.leaderboard = async () => [player];
  f.store.tradeState = async () => ({ market: after, player });
  const bots = new RunBots({ ...f, random }, [{ owner: player.owner, strategy: Breeze }]);
  bots.observe(before);
  f.advance(1000);
  bots.observe(after);
  f.advance(1999);
  await bots.step(after, 1);
  expect(f.actions.buy).not.toHaveBeenCalled();
});

it("retains a retired bot's gross purchases after a full sale and a human buy", async () => {
  const f = fake();
  const seed = 1000n * SHARE;
  const start = {
    ...market,
    collateral: seed,
    stormReserve: seed,
    calmReserve: seed,
    treasury: 9n * seed,
  };
  const invested = 590n * SHARE;
  const buy = quoteBuy(start, player, 100n, "storm", invested);
  if (!buy.ok) throw Error(buy.error);
  const old = { ...player, owner: "old", seasonId: 1n, invested };
  const sale = quoteSell(
    { ...start, ...buy, openPositions: 1 },
    { ...old, storm: buy.out },
    110n,
    "storm",
    buy.out,
  );
  if (!sale.ok) throw Error(sale.error);
  const human = quoteBuy({ ...start, ...sale }, player, 140n, "calm", 500n * SHARE);
  if (!human.ok) throw Error(human.error);
  const current = { ...start, ...human, openPositions: 1, lastAt: 188n };
  f.store.leaderboard = async () => [
    player,
    { ...old, proceeds: sale.out },
    { ...player, owner: "human", seasonId: 1n, calm: human.out, invested: 500n * SHARE },
  ];
  f.store.tradeState = async () => ({ market: current, player });
  const bots = new RunBots({ ...f, random }, [{ owner: "old", strategy: Breeze }]);
  bots.replace([{ owner: player.owner, strategy: Breeze }]);
  f.advance(88000);
  await bots.step(current, 1);
  expect(f.actions.buy).not.toHaveBeenCalled();
});

it("enforces pool sizing even for a strategy proposing more than the maximum", async () => {
  const f = fake();
  f.store.leaderboard = async () => [player];
  const bots = new RunBots({ ...f, random }, [
    {
      owner: player.owner,
      strategy: () => ({ kind: "buy", side: "storm", amount: player.balance }),
    },
  ]);
  await bots.step(market, 1);
  expect(f.actions.buy).toHaveBeenCalledWith(
    player.owner,
    "storm",
    (market.collateral * 6n) / 100n,
    expect.any(BigInt),
    expect.any(Function),
  );
});

it("rechecks the bot at broadcast when a human trades during signing", async () => {
  const f = fake();
  const q = quoteBuy(market, player, 100n, "storm", SHARE);
  if (!q.ok) throw Error(q.error);
  const me = { ...player, owner: "Breeze" };
  f.store.locate = async (owner) =>
    owner.endsWith("-1") ? { where: "missing" } : { where: "rollup", player: { ...me, owner } };
  f.store.leaderboard = async () => [me];
  f.store.tradeState = async () => ({ market, player: me });
  const garden = await RunGarden.create({
    ...f,
    random,
    derive: async (name, index) => (index ? `${name}-${index}` : name),
    join: vi.fn(),
    changed: vi.fn(),
  });
  const allowed: boolean[] = [];
  f.actions.buy = async () => {
    allowed.push(garden.canSendTrade());
    await garden.step({ market: { ...market, ...q }, slot: 1001n });
    allowed.push(garden.canSendTrade());
    throw Error("Cancelled");
  };
  garden.visitors(1);
  await garden.step({ market, slot: 1000n });
  await garden.step({ market, slot: 1000n });
  expect(allowed).toEqual([true, false]);
  expect(garden.canSendTrade()).toBe(false);
});

function cashFixture() {
  const f = fake();
  const request = { id: "A", owner: "alice", destination: "bob", amount: SHARE, rejoin: false };
  let raw: string | undefined;
  const journal = {
    load: (): CashState | undefined =>
      raw
        ? JSON.parse(raw, (key, v) =>
            ["amount", "balanceBeforeSend", "lastValidBlockHeight"].includes(key) ? BigInt(v) : v,
          )
        : undefined,
    save: (state: CashState) => {
      raw = JSON.stringify(state, (_, v) => (typeof v === "bigint" ? String(v) : v));
    },
  };
  return { f, request, journal, tab: () => new CashOut(f, journal) };
}
it("survives a failed read before harvest, after harvest, on exit and on the paid return", async () => {
  const { f, request, tab } = cashFixture();
  const timeout = Error("timeout");
  const locate = vi
    .spyOn(f.store, "locate")
    .mockRejectedValueOnce(timeout)
    .mockResolvedValueOnce({ where: "rollup", player: { ...player, storm: SHARE } })
    .mockRejectedValueOnce(timeout)
    .mockResolvedValueOnce({ where: "rollup", player })
    .mockRejectedValueOnce(timeout)
    .mockResolvedValueOnce({ where: "base", player })
    .mockResolvedValueOnce({ where: "base", player })
    .mockRejectedValueOnce(timeout);
  const done = await tab().start({ ...request, rejoin: true });
  expect(done.stage).toBe("done");
  expect(locate).toHaveBeenCalledTimes(9);
  expect(f.actions.harvest).toHaveBeenCalledOnce();
  expect(f.actions.exit).toHaveBeenCalledOnce();
  expect(f.actions.withdraw).toHaveBeenCalledOnce();
  expect(f.actions.rejoin).toHaveBeenCalledOnce();
});

it.each(["exit", "withdraw"] as const)(
  "keeps the original %s signature through a failed status poll",
  async (stage) => {
    const { f, request, journal, tab } = cashFixture();
    const pending = { signature: "original", lastValidBlockHeight: 123n };
    journal.save({ ...request, stage, pending });
    f.at({ where: "base", player });
    const status = vi
      .spyOn(f.actions, "status")
      .mockResolvedValueOnce("pending")
      .mockRejectedValueOnce(Error("timeout"))
      .mockImplementationOnce(async () => {
        expect(journal.load()?.pending).toEqual(pending);
        return "confirmed";
      });
    expect((await tab().resume(request)).stage).toBe("done");
    const layer = stage === "exit" ? "rollup" : "base";
    expect(status.mock.calls).toEqual([
      [layer, pending, 60000],
      [layer, pending, 59500],
      [layer, pending, 59000],
    ]);
    expect(f.actions.exit).not.toHaveBeenCalled();
    expect(f.actions.withdraw).toHaveBeenCalledTimes(stage === "withdraw" ? 0 : 1);
  },
);

it("retains the payment signature when every status read times out, including across reload", async () => {
  const { f, request, journal, tab } = cashFixture();
  const pending = { signature: "uncertain", lastValidBlockHeight: 123n };
  journal.save({ ...request, stage: "withdraw", pending });
  const offline = Error("RPC offline");
  const status = vi.spyOn(f.actions, "status").mockRejectedValue(offline);
  await expect(tab().resume(request)).rejects.toBe(offline);
  expect(journal.load()?.pending).toEqual(pending);
  status.mockResolvedValue("confirmed");
  expect((await tab().resume(request)).stage).toBe("done");
  expect(status).toHaveBeenLastCalledWith("base", pending, expect.any(Number));
  expect(f.actions.withdraw).not.toHaveBeenCalled();
});

it("keeps an expired payment pending if the balance changed after a failed read", async () => {
  const { f, request, journal, tab } = cashFixture();
  const pending = { signature: "original", lastValidBlockHeight: 123n };
  journal.save({ ...request, stage: "withdraw", pending, balanceBeforeSend: player.balance });
  vi.spyOn(f.actions, "status").mockResolvedValue("expired");
  f.at({ where: "base", player: { ...player, balance: player.balance - SHARE } });
  vi.spyOn(f.store, "locate").mockRejectedValueOnce(Error("timeout"));
  await expect(tab().resume(request)).rejects.toThrow(/Balance changed/);
  expect(journal.load()?.pending).toEqual(pending);
  expect(f.actions.withdraw).not.toHaveBeenCalled();
});

it("rejects stale tab A after completing A then B, even as a new request", async () => {
  const { f, request, journal, tab } = cashFixture();
  f.at({ where: "base", player });
  journal.save({ ...request, stage: "withdraw" });
  const a = journal.load();
  if (!a) throw Error("Missing withdrawal A");
  const other = tab();
  await tab().run(a);
  await tab().run({ ...request, id: "B" });
  await expect(other.run(a)).rejects.toThrow();
  await expect(tab().start(request)).rejects.toThrow();
  await expect(tab().resume({ ...request, id: "C" })).rejects.toThrow();
  expect(f.actions.withdraw).toHaveBeenCalledTimes(2);
});
it("checks destination before exit and permits cancellation only before payment or after a definite refusal", async () => {
  const { f, request, journal, tab } = cashFixture();
  f.actions.validateDestination = vi.fn(async () => {
    throw new GameError("destination");
  });
  await expect(tab().run(request)).rejects.toMatchObject({ code: "destination" });
  expect(f.actions.exit).not.toHaveBeenCalled();
  f.actions.validateDestination = vi.fn();
  f.at({ where: "base", player });
  f.actions.withdraw = async (_, __, ___, save) => {
    await save({ signature: "proposal", lastValidBlockHeight: 10n });
    throw new GameError("destination");
  };
  await expect(tab().run(request)).rejects.toMatchObject({ code: "destination" });
  expect(journal.load()?.pending).toBeUndefined();
  await tab().cancel(request.id);
  expect(journal.load()).toMatchObject({ stage: "done", cancelled: true });
  f.actions.rejoin = async () => f.at({ where: "rollup", player });
  await new JoinGame(f).run(request.owner);
  f.at({ where: "base", player });
  f.actions.withdraw = async (_, __, ___, save) => {
    await save({ signature: "unknown", lastValidBlockHeight: 10n });
    throw Error("offline");
  };
  await expect(tab().start({ ...request, id: "corrected", destination: "carol" })).rejects.toThrow(
    "offline",
  );
  await expect(tab().cancel("corrected")).rejects.toThrow();
  expect(journal.load()?.pending?.signature).toBe("unknown");
});
it("stays before exit while delegation is pending, then exits from the rollup", async () => {
  const { f, request, journal, tab } = cashFixture();
  f.at({ where: "pending" });
  await expect(tab().run(request)).rejects.toThrow(/timed out/);
  expect(journal.load()?.stage).toBe("harvest");
  f.at({ where: "rollup", player });
  f.actions.exit = vi.fn(async () => f.at({ where: "base", player }));
  await tab().resume(request);
  expect(f.actions.exit).toHaveBeenCalledOnce();
});
it("protects the displayed absolute minimum even after a fresh quote", async () => {
  const f = fake();
  const request = { kind: "buy", side: "calm", amount: SHARE, minOut: 3n * SHARE } as const;
  const trade = new PlaceTrade(f);
  expect(await trade.run("alice", request, 10000n)).toMatchObject({
    ok: false,
    message: "The price moved. Check the new price.",
  });
  expect(f.actions.buy).not.toHaveBeenCalled();
  await trade.run("alice", { ...request, minOut: SHARE }, 0n);
  expect(f.actions.buy).toHaveBeenCalledWith("alice", "calm", SHARE, SHARE, expect.any(Function));
});

it.each([-10, 10])(
  "uses chain time at the lock and bell with device offset %is",
  async (offset) => {
    const f = fake();
    f.advance((89 + offset) * 1000);
    const trade = new PlaceTrade(f);
    const request = { kind: "buy", side: "calm", amount: SHARE } as const;
    f.store.tradeState = async () => ({ market: { ...market, lastAt: 189n }, player });
    expect((await trade.run("alice", request, 0n)).ok).toBe(true);
    f.advance(1000);
    expect(await trade.run("alice", request, 0n)).toMatchObject({
      ok: false,
      error: "TradingClosed",
    });
    f.advance(29000);
    const k = new RunKeeper(f);
    const s = { market: { ...market, lastAt: 219n }, slot: 1000n };
    expect(await k.step(s)).toBe("idle");
    f.advance(1000);
    expect(await k.step(s)).toBe("ring");
  },
);
it("checks for a new bell between harvests and sends at most four harvests", async () => {
  const f = fake();
  const keeper = new RunKeeper(f);
  const s = { market: { ...market, seasonId: 2n, results: [result] }, slot: 1000n };
  f.store.openPositions = async () =>
    Array.from({ length: 9 }, (_, i) => ({ ...player, owner: String(i), seasonId: 1n, storm: 1n }));
  await keeper.step(s);
  expect(f.actions.harvest).toHaveBeenCalledTimes(4);
  f.actions.harvest = vi.fn(async () => {
    await keeper.step({ market: { ...s.market, lastAt: 220n }, slot: 1001n });
  });
  expect(await keeper.step(s)).toBe("ring");
  expect(f.actions.harvest).toHaveBeenCalledOnce();
  expect(f.actions.ringBell).toHaveBeenCalledOnce();
});
it("backs off a broken crank independently from harvests and bells", async () => {
  const f = fake();
  const k = new RunKeeper(f);
  const s = { market: { ...market, seasonId: 2n, results: [result], crank: null }, slot: 1000n };
  f.actions.repairCrank = vi.fn(async () => {
    throw Error("broken");
  });
  f.store.openPositions = async () => [{ ...player, seasonId: 1n, storm: 1n }];
  await k.step(s);
  await k.step(s);
  expect(f.actions.repairCrank).toHaveBeenCalledOnce();
  expect(f.actions.harvest).toHaveBeenCalled();
  expect(await k.step({ ...s, market: { ...s.market, lastAt: 220n } })).toBe("ring");
});
it("discovers all funded generations before trading and includes their gross spend", async () => {
  const f = fake();
  const me = { ...player, owner: "Breeze-2" };
  const old = { ...player, owner: "Breeze-1", seasonId: 1n, invested: 1000n * SHARE };
  f.store.locate = async (owner) =>
    owner.endsWith("-3") ? { where: "missing" } : { where: "rollup", player: { ...player, owner } };
  f.store.leaderboard = async () => [old, me];
  f.store.tradeState = async () => ({ market, player: me });
  const garden = await RunGarden.create({
    ...f,
    random,
    derive: async (n, g) => `${n}-${g}`,
    join: vi.fn(),
    changed: vi.fn(),
  });
  garden.visitors(1);
  const s = { market, slot: 1000n };
  await garden.step(s);
  expect(garden.labels()).toHaveLength(12);
  expect(garden.labels()).toContainEqual({ name: "Breeze", owner: me.owner });
  await garden.step(s);
  expect(f.actions.buy).not.toHaveBeenCalled();
});
it("warns once and skips joins and replacements when a grant cannot buy a minimum order", async () => {
  const f = fake();
  f.store.locate = async (owner) =>
    owner === "Breeze-0"
      ? { where: "rollup", player: { ...player, balance: 0n } }
      : { where: "missing" };
  const join = vi.fn();
  const garden = await RunGarden.create({
    ...f,
    random,
    derive: async (n, g) => `${n}-${g}`,
    join,
    changed: vi.fn(),
  });
  garden.visitors(1);
  const s = {
    market: {
      ...market,
      phase: "idle" as const,
      treasury: 2000000n * SHARE,
      config: { ...market.config, seedMax: 200000n * SHARE },
    },
    slot: 1000n,
  };
  await garden.step(s);
  f.advance(16000);
  await garden.step(s);
  expect(join).not.toHaveBeenCalled();
  expect(garden.labels()).toHaveLength(4);
  expect(f.log.warn).toHaveBeenCalledTimes(1);
});

it("checks minimum orders against current collateral even when the opening seed was smaller", async () => {
  const f = fake();
  f.at({ where: "missing" });
  const join = vi.fn();
  const garden = await RunGarden.create({
    ...f,
    random,
    derive: async (name) => name,
    join,
    changed: vi.fn(),
  });
  garden.visitors(1);
  await garden.step({ market: { ...market, collateral: 150000n * SHARE }, slot: 1000n });
  expect(join).not.toHaveBeenCalled();
  expect(f.log.warn).toHaveBeenCalledTimes(1);
});
it.each(["retry", "void"])("gives a fresh %s priority over a player scan", async (action) => {
  const f = fake();
  const k = new RunKeeper(f);
  const s = { market: { ...market, seasonId: 2n, results: [result] }, slot: 1000n };
  f.store.openPositions = async () => {
    await k.step({
      ...s,
      market: {
        ...s.market,
        phase: "drawing",
        bellRequestedAt: 220n,
        lastAt: action === "retry" ? 235n : 820n,
      },
    });
    return [{ ...player, seasonId: 1n, storm: 1n }];
  };
  expect(await k.step(s)).toBe(action);
  expect(f.actions.harvest).not.toHaveBeenCalled();
});
it("checks the displayed sale minimum and preserves the slippage refusal code", async () => {
  const f = fake();
  const buy = quoteBuy(market, player, 100n, "calm", SHARE);
  if (!buy.ok) throw Error(buy.error);
  f.store.tradeState = async () => ({
    market: { ...market, ...buy, openPositions: 1 },
    player: { ...player, calm: buy.out, seasonId: 1n },
  });
  expect(
    await new PlaceTrade(f).run(
      "alice",
      { kind: "sell", amount: buy.out, side: "calm", minOut: SHARE },
      10000n,
    ),
  ).toMatchObject({
    ok: false,
    error: "Slippage",
    message: "The price moved. Check the new price.",
  });
  expect(f.actions.sell).not.toHaveBeenCalled();
});

const openingPool = {
  ...market,
  collateral: 1000n * SHARE,
  stormReserve: 1000n * SHARE,
  calmReserve: 1000n * SHARE,
  config: { ...market.config, feePpm: 20000n, seedMax: 1000n * SHARE },
};

it.each(["quote read", "preparation", "signing", "closed", "changed"])(
  "FINAL-04 stops a second-89 buy before broadcast after %s",
  async (delay) => {
    const f = fake();
    const first = quoteBuy(openingPool, player, 100n, "storm", 10n * SHARE);
    if (!first.ok) throw Error(first.error);
    let current = { ...openingPool, ...first, lastAt: 189n };
    expect(quoteBuy(current, player, 189n, "storm", 10n * SHARE)).toMatchObject({ out: 19318332n });
    f.store.tradeState = async () => {
      if (delay === "quote read") f.advance(34000);
      return { market: current, player };
    };
    const broadcast = vi.fn();
    f.actions.buy = async (_, side, amount, minOut, check) => {
      expect(minOut).toBe(19125148n);
      if (delay === "preparation") f.advance(34000);
      await check?.();
      if (delay === "signing") f.advance(34000);
      current =
        delay === "closed"
          ? { ...current, lastAt: 190n }
          : {
              ...current,
              phase: "idle",
              lastAt: 223n,
              meter: { ...current.meter, lastTickAt: 223n, publishedAt: 223n },
            };
      if (delay !== "closed") {
        expect(quoteBuy(current, player, current.lastAt, side, amount, minOut)).toMatchObject({
          ok: true,
          seasonId: 2n,
          out: 19504892n,
        });
      }
      await check?.();
      broadcast();
      return { signature: "late", seasonId: 2n, out: 19504892n, fee: 200000n };
    };
    const result = await new PlaceTrade(f).run(
      "alice",
      { kind: "buy", side: "storm", amount: 10n * SHARE },
      10000n,
    );
    expect(result).toMatchObject({
      ok: false,
      error:
        delay === "closed"
          ? "TradingClosed"
          : delay === "changed"
            ? "SeasonChanged"
            : "OrderExpired",
    });
    expect(broadcast).not.toHaveBeenCalled();
  },
);

it("FINAL-15 announces completed recovery only after all replacement lookups succeed", async () => {
  const game = fake();
  const changed = vi.fn();
  const garden = await RunGarden.create({
    ...game,
    random,
    derive: async (name, i) => `${name}-${i}`,
    join: async () => {},
    changed,
  });
  game.store.locate = vi.fn().mockRejectedValue(Error("base offline"));
  garden.visitors(1);
  const snapshot = { market, slot: 1000n };
  await expect(garden.step(snapshot)).rejects.toThrow("base offline");
  expect(garden.botsReady).toBe(false);
  game.advance(15001);
  game.store.locate = async (owner) =>
    owner.endsWith("-0") || owner === "Contrarian-1"
      ? { where: "rollup", player: { ...player, owner } }
      : { where: "missing" };
  await garden.step(snapshot);
  expect(garden.botsReady).toBe(true);
  expect(garden.labels()).toContainEqual({ owner: "Contrarian-1", name: "Contrarian" });
  expect(changed).toHaveBeenCalled();
});

it("FINAL-04 accepts the first buy opening the quoted next season", async () => {
  const game = fake();
  const idle = { ...openingPool, phase: "idle" as const };
  game.store.tradeState = async () => ({ market: idle, player });
  game.actions.buy = async (_, _side, _amount, _minOut, check) => {
    await check?.();
    await check?.();
    return { signature: "open", seasonId: 2n, out: 19504892n, fee: 200000n };
  };
  expect(
    await new PlaceTrade(game).run(
      "alice",
      { kind: "buy", side: "storm", amount: 10n * SHARE },
      10000n,
    ),
  ).toMatchObject({ ok: true, quote: { seasonId: 2n }, seasonId: 2n });
});
