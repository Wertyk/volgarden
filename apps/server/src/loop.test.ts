import {
  type GameActions,
  GameError,
  type MarketFeed,
  RunGarden,
  type Snapshot,
} from "@volgarden/application";
import type { MarketView } from "@volgarden/domain";
import { afterEach, expect, it, vi } from "vitest";
import { market, player, result } from "../../../packages/domain/test/fixtures";
import { logGarden } from "./garden-log";
import { MarketLoop, shutdown } from "./loop";

afterEach(() => vi.useRealTimers());
function chain() {
  let now = 220n;
  let state: MarketView = { ...market, lastAt: now };
  let slot = 1000n;
  let fault = () => {};
  let callback = true;
  const payments = new Map<bigint, number>();
  const settle = (isVoid: boolean) => {
    state = {
      ...state,
      phase: "idle",
      results: [{ ...result, void: isVoid, seasonId: state.seasonId, openPositions: 2 }],
    };
  };
  const actions: GameActions = {
    ringBell: vi.fn(async () => {
      fault();
      state = {
        ...state,
        phase: "drawing",
        bellRequestedAt: now,
      };
      if (callback) settle(false);
      fault();
    }),
    voidSeason: vi.fn(async () => {
      fault();
      settle(true);
      fault();
    }),
    repairCrank: vi.fn(async () => {
      fault();
      state = { ...state, crank: "repaired", lastTickSlot: slot };
    }),
    harvest: vi.fn(async (owner) => {
      fault();
      const key = 2n * state.seasonId + BigInt(owner);
      payments.set(key, (payments.get(key) ?? 0) + 1);
      state = {
        ...state,
        results: state.results.map((r) => ({ ...r, openPositions: r.openPositions - 1 })),
      };
      fault();
    }),
    join: vi.fn(),
    rejoin: vi.fn(),
    withdraw: vi.fn(),
    exit: vi.fn(),
    tickFallback: vi.fn(),
    buy: vi.fn(),
    sell: vi.fn(),
    status: vi.fn(),
  };
  const snapshot = () => ({ market: state, slot });
  const store = {
    openPositions: async () => {
      fault();
      return ["0", "1"]
        .filter((id) => !payments.has(state.seasonId * 2n + BigInt(id)))
        .map((owner) => ({ ...player, owner, storm: 1n, seasonId: state.seasonId }));
    },
    locate: vi.fn(),
    leaderboard: vi.fn(),
    tradeState: vi.fn(),
  };
  const log = vi.fn();
  const join = vi.fn();
  const restart = async () => {
    const observed = logGarden(actions, store, log);
    const garden = await RunGarden.create({
      ...observed,
      clock: { nowMs: () => Number(now) * 1000, sleep: vi.fn() },
      random: { next: () => 0 },
      derive: async (name) => name,
      join,
      changed: vi.fn(),
    });
    return {
      visitors: (count: number) => garden.visitors(count),
      step: (snapshot: Snapshot) => observed.step(garden, snapshot),
    };
  };
  return {
    log,
    join,
    store,
    restart,
    snapshot,
    actions,
    payments,
    open: (seasonId: bigint) => {
      state = { ...market, seasonId, openedAt: now - 120n, lastAt: now };
    },
    set: (patch: Partial<MarketView>) => {
      state = { ...state, ...patch };
    },
    advance: (seconds: bigint) => {
      now += seconds;
      state = { ...state, lastAt: now };
    },
    fail: (fn: () => void) => {
      fault = fn;
    },
    callback: (enabled: boolean) => {
      callback = enabled;
    },
    silent: () => {
      slot += 100n;
    },
  };
}
it("preserves the failing keeper action, including the season of each unharvested position", async () => {
  const c = chain();
  c.fail(() => {
    throw new GameError("BellTooEarly");
  });
  await (await c.restart()).step(c.snapshot());
  c.advance(600n);
  c.fail(() => {
    throw Object.assign(Error("private"), { code: -32005 });
  });
  await (await c.restart()).step(c.snapshot());
  c.set({ seasonId: 3n, phase: "idle", crank: null });
  c.fail(() => {
    throw new DOMException("private", "TimeoutError");
  });
  await (await c.restart()).step(c.snapshot());
  c.set({ crank: "scheduled", results: [result, { ...result, seasonId: 2n }] });
  c.store.openPositions = async () => [{ ...player, storm: 1n, seasonId: 2n }];
  c.fail(() => {
    throw new GameError("NoPosition");
  });
  await (await c.restart()).step(c.snapshot());
  expect(c.log.mock.calls.flat()).toEqual([
    { event: "keeper_retry", action: "ring", season_id: "1", reason: "BellTooEarly" },
    { event: "keeper_retry", action: "void", season_id: "1", reason: "rpc_-32005" },
    { event: "keeper_retry", action: "repair", season_id: "3", reason: "timeout" },
    { event: "keeper_retry", action: "harvest", season_id: "2", reason: "NoPosition" },
  ]);
});
it("distinguishes bot join, trade lookup and trade refusal without logging the bot", async () => {
  const c = chain();
  c.set({ openedAt: 220n, lastAt: 220n });
  const me = { ...player, owner: "Breeze" };
  c.store.locate.mockResolvedValue({ where: "missing" });
  c.join.mockRejectedValueOnce(Object.assign(Error("private"), { status: 429 }));
  c.store.leaderboard
    .mockRejectedValueOnce(
      new TypeError("fetch failed", {
        cause: Object.assign(Error("private"), { code: "ECONNRESET" }),
      }),
    )
    .mockResolvedValue([me]);
  c.store.tradeState.mockResolvedValue({ market: c.snapshot().market, player: me });
  vi.mocked(c.actions.buy)
    .mockRejectedValueOnce(new GameError("Slippage"))
    .mockResolvedValue({ signature: "fill", seasonId: 1n, out: 1n, fee: 0n });
  const garden = await c.restart();
  garden.visitors(1);
  await garden.step(c.snapshot());
  await garden.step(c.snapshot());
  c.advance(3n);
  await garden.step(c.snapshot());
  c.advance(3n);
  await garden.step(c.snapshot());
  expect(c.log.mock.calls.flat()).toEqual([
    { event: "bot_deferred", action: "join", season_id: "1", reason: "http_429" },
    { event: "bot_deferred", action: "trade", season_id: "1", reason: "network_ECONNRESET" },
    { event: "bot_deferred", action: "trade", season_id: "1", reason: "Slippage" },
    { event: "transaction_confirmed", action: "trade", season_id: "1", signature: "fill" },
  ]);
});
it("keeps the class of errors between port calls in the bot and keeper steps", async () => {
  const c = chain();
  c.set({ openedAt: 220n, lastAt: 220n });
  const broken = {
    ...player,
    get seasonId(): bigint {
      throw new RangeError("private");
    },
  };
  c.store.locate.mockResolvedValue({ where: "missing" });
  c.store.leaderboard.mockResolvedValue([broken]);
  const garden = await c.restart();
  garden.visitors(1);
  await garden.step(c.snapshot());
  await garden.step(c.snapshot());
  expect(c.log.mock.calls.flat()).toEqual([
    { event: "step_failed", action: "step", season_id: "1", reason: "unexpected_RangeError" },
  ]);
  c.set({ phase: "idle", results: [result] });
  c.store.openPositions = async () => [broken];
  await garden.step(c.snapshot());
  expect(c.log.mock.calls.flat()).toEqual([
    { event: "step_failed", action: "step", season_id: "1", reason: "unexpected_RangeError" },
    { event: "step_failed", action: "step", season_id: "1", reason: "unexpected_RangeError" },
  ]);
});
it.each(["live", "drawing"] as const)(
  "voids an overdue %s season first on wake, even with a stalled crank and visitors",
  async (phase) => {
    const c = chain();
    c.advance(600n);
    c.silent();
    c.set({ phase, seasonId: 2n, bellRequestedAt: 819n, results: [result] });
    const garden = await c.restart();
    garden.visitors(1);
    await garden.step(c.snapshot());
    expect(c.actions.voidSeason).toHaveBeenCalledOnce();
    expect(c.actions.ringBell).not.toHaveBeenCalled();
    expect(c.actions.repairCrank).not.toHaveBeenCalled();
    expect(c.actions.harvest).not.toHaveBeenCalled();
    expect(c.join).not.toHaveBeenCalled();
    expect(c.store.locate).not.toHaveBeenCalled();
    expect(c.snapshot().market.results[0].void).toBe(true);
  },
);
it("recovers live, drawing, idle, void and crank work from the first snapshot without visitors", async () => {
  const c = chain();
  const restart = async () => {
    await (await c.restart()).step(c.snapshot());
  };
  c.callback(false);
  await restart();
  expect(c.snapshot().market.phase).toBe("drawing");
  c.advance(15n);
  await restart();
  expect(c.actions.ringBell).toHaveBeenCalledTimes(2);
  c.advance(585n);
  await restart();
  expect(c.actions.voidSeason).toHaveBeenCalledOnce();
  await restart();
  expect(c.actions.harvest).toHaveBeenCalledTimes(2);
  c.silent();
  await restart();
  expect(c.actions.repairCrank).toHaveBeenCalledOnce();
  c.set({ crank: null });
  await restart();
  expect(c.actions.repairCrank).toHaveBeenCalledTimes(2);
});
it("settles 200 seasons with random RPC failures before and after mutations, restarts and dropped callbacks", async () => {
  let seed = 987;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  const c = chain();
  let garden = await c.restart();
  let failures = 0;
  c.fail(() => {
    if (random() < 0.23) {
      failures++;
      throw Error("RPC unavailable");
    }
  });
  for (let seasonId = 1n; seasonId <= 200n; seasonId++) {
    c.open(seasonId);
    c.callback(random() > 0.15);
    for (let tick = 0; tick < 100; tick++) {
      if (random() < 0.12) garden = await c.restart();
      if (random() > 0.1) await garden.step(c.snapshot());
      c.advance(31n);
      const m = c.snapshot().market;
      if (m.phase === "idle" && m.results[0].openPositions === 0) break;
    }
    expect(c.snapshot().market.results[0]?.openPositions).toBe(0);
  }
  expect(failures).toBeGreaterThan(100);
  expect(c.actions.voidSeason).toHaveBeenCalled();
  expect(vi.mocked(c.actions.ringBell).mock.calls.length).toBeGreaterThan(200);
  expect(c.payments.size).toBe(400);
  expect(new Set(c.payments.values())).toEqual(new Set([1]));
});
it("clamps crank age to zero when the tick is newer than the slot read", async () => {
  const c = chain();
  const { slot } = c.snapshot();
  c.set({ lastTickSlot: slot + 1n });
  let push: (snapshot: Snapshot) => void = () => {};
  const feed: MarketFeed = {
    snapshot: async () => c.snapshot(),
    subscribe: (fn) => {
      push = fn;
      return () => {};
    },
  };
  const loop = new MarketLoop(feed, async () => {}, c.log);
  try {
    expect(loop.crankHealth().crankAgeSlots).toBeNull();
    loop.start();
    push(c.snapshot());
    expect(loop.crankHealth().crankAgeSlots).toBe("0");
    push({ ...c.snapshot(), slot: slot + 4n });
    expect(loop.crankHealth().crankAgeSlots).toBe("3");
  } finally {
    await loop.stop();
  }
});
it("recovers from subscription silence, ignores late reads and drains a SIGTERM during an action in under 5s", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(101000);
  const c = chain();
  const pending = Promise.withResolvers<void>();
  const unsubscribe = vi.fn();
  let push: (snapshot: Snapshot) => void = () => {};
  const feed: MarketFeed = {
    snapshot: vi
      .fn()
      .mockRejectedValueOnce(Error("RPC read timed out"))
      .mockResolvedValue(c.snapshot()),
    subscribe: (fn) => {
      push = fn;
      return unsubscribe;
    },
  };
  const log = vi.fn();
  const step = vi.fn(async () => pending.promise);
  const loop = new MarketLoop(feed, step, log);
  loop.start();
  await vi.advanceTimersByTimeAsync(2100);
  expect(log).toHaveBeenCalledOnce();
  expect(log).toHaveBeenCalledWith({
    event: "snapshot_failed",
    action: "snapshot",
    reason: "timeout",
    season_id: null,
  });
  expect(loop.crankHealth()).toEqual({ crankAgeSeconds: 3, crankAgeSlots: "0" });
  expect(step).toHaveBeenCalledOnce();
  push({ ...c.snapshot(), slot: 999n });
  expect(step).toHaveBeenCalledOnce();
  const close = vi.fn(async () => {
    await loop.stop();
  });
  const force = vi.fn();
  const done = shutdown(close, force);
  expect(unsubscribe).toHaveBeenCalledOnce();
  push({ ...c.snapshot(), slot: 1001n });
  await vi.advanceTimersByTimeAsync(4600);
  await done;
  expect(force).toHaveBeenCalledOnce();
  expect(step).toHaveBeenCalledOnce();
  pending.resolve();
  expect(vi.getTimerCount()).toBe(0);
});
it("reports a new settlement once across repeated snapshots and keeps the failed step's season", async () => {
  const c = chain();
  let push: (snapshot: Snapshot) => void = () => {};
  const feed: MarketFeed = {
    snapshot: async () => c.snapshot(),
    subscribe: (fn) => {
      push = fn;
      return () => {};
    },
  };
  const log = vi.fn();
  const pending = Promise.withResolvers<void>();
  const step = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(undefined);
  const loop = new MarketLoop(feed, step, log);
  loop.start();
  await Promise.resolve();
  c.set({
    phase: "idle",
    results: [{ ...result, void: true, voidReason: 2 }],
  });
  push(c.snapshot());
  push(c.snapshot());
  c.set({ seasonId: 2n, phase: "live" });
  push(c.snapshot());
  pending.reject(new DOMException("private data", "TimeoutError"));
  await loop.stop();
  expect(log.mock.calls.flat()).toEqual([
    { event: "season_settled", season_id: "1", storm_ppm: 500000, void: true, void_reason: 2 },
    { event: "step_failed", action: "step", season_id: "1", reason: "timeout" },
  ]);
});

it("keeps the socket state when a same-slot poll arrives late", async () => {
  const pending = Promise.withResolvers<Snapshot>();
  let push: (s: Snapshot) => void = () => {};
  const step = vi.fn(async () => {});
  const loop = new MarketLoop(
    {
      subscribe: (fn) => {
        push = fn;
        return () => {};
      },
      snapshot: () => pending.promise,
    },
    step,
    vi.fn(),
  );
  loop.start();
  push({ market: { ...market, seasonId: 2n }, slot: 10n });
  pending.resolve({ market, slot: 10n });
  await pending.promise;
  await loop.stop();
  expect(loop.seasonId).toBe(2n);
  expect(step).toHaveBeenCalledOnce();
});
