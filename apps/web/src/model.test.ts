import { CashOut, JoinGame } from "@volgarden/application";
import { PPM, quoteBuy, SHARE, sigmaBps } from "@volgarden/domain";
import { describe, expect, it, vi } from "vitest";
import { deflection, drawingSecond, drawStrip, stormStrength } from "./drawing";
import { fakeSession, sample } from "./fake";
import {
  amountOf,
  card,
  dismiss,
  emptyPlayer,
  format,
  hints,
  holding,
  observe,
  plate,
  shareResult,
  specimen,
} from "./model";
import { capture, decode, encode, frames } from "./recording";

describe("field observations", () => {
  it("keeps the height of every peak across the checkpoint and tick boundary", () => {
    const peaks = [0.00001, 0.0001, 0.0005, 0.001, 0.005, 0.01, 0.02];
    expect(deflection(0)).toBe(0);
    for (const [i, move] of peaks.entries()) {
      expect(deflection(move)).toBeGreaterThan(deflection(peaks[i - 1] ?? 0) + 0.01);
      expect(deflection(move)).toBeLessThan(1);
      expect(deflection(-move)).toBe(-deflection(move));
    }
    const m = sample(15);
    const history = observe(undefined, {
      ...m,
      checkpoints: [
        { price: 1000000n, sumSq: 0n },
        { price: 1010000n, sumSq: 0n },
      ],
      meter: { ...m.meter, prevPrice: 1010000n },
    });
    const tick = sample(16);
    const live = observe(history, { ...tick, meter: { ...tick.meter, prevPrice: 1020100n } });
    expect(live.points[0]).toEqual(history.points[0]);
    expect(live.points.map((p) => p.checkpoint)).toEqual([true, false]);
    expect(live.points.map((p) => deflection(p.move))).toEqual([
      deflection(0.01),
      deflection(0.01),
    ]);
  });
  it("draws only over the lock, from the end through the callback", async () => {
    const end = sample(1200);
    const drawing = (await fakeSession("drawing").feed.snapshot()).market;
    expect(drawingSecond(sample(1199), false)).toBeNull();
    expect(drawingSecond(end, false)).not.toBeNull();
    const seconds = new Set<number | null>();
    for (let i = 0n; i < 40n; i++) {
      const m = { ...drawing, meter: { ...drawing.meter, samples: drawing.meter.samples + i } };
      const second = drawingSecond(m, false);
      expect(second).toBeGreaterThanOrEqual(90);
      expect(second).toBeLessThan(120);
      seconds.add(second);
      expect(drawingSecond(m, true)).toEqual(drawingSecond(end, true));
    }
    expect(seconds.size).toBeGreaterThan(10);
    expect(drawingSecond((await fakeSession("result").feed.snapshot()).market, false)).toBeNull();
    expect(drawingSecond((await fakeSession("void").feed.snapshot()).market, false)).toBeNull();
  });
  it("shares only a positive net season result, including sale proceeds", async () => {
    const { market } = await fakeSession("result").feed.snapshot();
    const result = { ...market.results[0], seasonId: 4n, stormPpm: 750000n };
    const me = {
      ...emptyPlayer("you"),
      seasonId: 4n,
      storm: 100n * SHARE,
      invested: 50n * SHARE,
      proceeds: 2750000n,
    };
    const url = "https://garden.example";
    expect(shareResult(me, result, url)).toBe(
      "I read the storm right: +27.75 DEW on VolGarden, season 4. Guess how hard it shakes → https://garden.example",
    );
    expect(shareResult(me, { ...result, void: true }, url)).toBeNull();
    expect(shareResult(me, { ...result, seasonId: 3n }, url)).toBeNull();
    expect(shareResult(me, { ...result, stormPpm: 472500n }, url)).toBeNull();
    expect(shareResult(me, { ...result, stormPpm: 1000n }, url)).toBeNull();
  });
  it("uses only distinct account samples, with separate change counts", () => {
    const m = sample(0);
    const opening = observe(undefined, m);
    const a = sample(1);
    const first = observe(opening, a);
    expect(observe(first, { ...a, lastAt: a.lastAt + 1n }).points).toEqual(first.points);
    const b = { ...a, seasonSamples: 2n, meter: { ...a.meter, samples: a.meter.samples + 1n } };
    const next = observe(first, b);
    expect(next.points.at(-1)?.move).toBe(0);
    expect(next.changes).toBe(a.meter.priceChanges - m.meter.priceChanges);
    expect(next.exact).toBe(true);
    expect(observe(undefined, sample(158)).exact).toBe(false);
    expect(observe(next, { ...m, seasonId: 2n }).points).toHaveLength(0);
  });
  it("stops counting late ticks and measures both marks on the same scale", () => {
    const m = sample(1200);
    const last = observe(undefined, m);
    const late = observe(last, { ...m, meter: { ...m.meter, priceChanges: 123456n } });
    expect(late.changes).toBe(last.changes);
    const view = plate({ ...m, stormReserve: m.calmReserve, sumSq: m.strike * 120n });
    expect(view.real).toBe(view.expected);
    expect(view.phase).toBe("locked");
    expect(plate(sample(900)).secondsLeft).toBe(30);
    expect(plate(sample(899)).secondsLeft).toBe(1);
  });
  it("quotes the grant, respects fees and uses precise cash amounts", () => {
    const m = sample(300);
    const buy = card(m, undefined, "storm", 10n * SHARE);
    expect(buy.out).toBeGreaterThan(0n);
    expect(buy.out).toBeLessThan((10n * SHARE * PPM) / buy.price);
    expect(amountOf("10.000001")).toBe(10000001n);
    expect(amountOf("1.2345678")).toBe(0n);
    expect(amountOf("1e4")).toBe(0n);
    expect(format(-12345678n)).toBe("−12.34");
    expect(specimen("reed")).toEqual(specimen("reed"));
    expect(specimen("reed")).not.toEqual(specimen("aster"));
  });
  it("keeps rounded share prices complementary without rounding the quotes", () => {
    const m = sample(300);
    const storm = card(m, undefined, "storm", 10n * SHARE);
    const calm = card(m, undefined, "calm", 10n * SHARE);
    expect(storm.price + calm.price).toBe(PPM);
    expect(amountOf(storm.label) + amountOf(calm.label)).toBe(PPM);
  });
  it("rounds the settled split once, including half cents and the endpoints", async () => {
    const { market } = await fakeSession("result").feed.snapshot();
    for (const [stormPpm, pair] of [
      [0n, "0.00, Calm 1.00"],
      [164999n, "0.16, Calm 0.84"],
      [165000n, "0.17, Calm 0.83"],
      [999999n, "1.00, Calm 0.00"],
    ] as const) {
      const result = { ...market.results[0], stormPpm };
      expect(plate({ ...market, results: [result] }).report).toContain(`Storm pays ${pair}`);
    }
  });
  it("drives both weather extremes with the measured returns", async () => {
    const still = await fakeSession("still").feed.snapshot();
    const storm = await fakeSession("storm").feed.snapshot();
    expect(plate(still.market).ratio).toBeLessThan(0.3);
    expect(plate(storm.market).ratio).toBeGreaterThan(1.4);
    expect(still.market.strike).toBe(storm.market.strike);
    expect(still.market.checkpoints).not.toEqual(storm.market.checkpoints);
  });
  it("builds the storm continuously on either side of the line", () => {
    expect(stormStrength(0.25)).toBe(0);
    expect(stormStrength(1)).toBeGreaterThan(0.5);
    expect(stormStrength(2)).toBe(1);
    for (let i = 1; i <= 200; i++) {
      const step = stormStrength(i / 100) - stormStrength((i - 1) / 100);
      expect(step).toBeGreaterThanOrEqual(0);
      expect(step).toBeLessThan(0.03);
    }
  });
  it("uses the settled reason even if a timeout also had poor coverage", async () => {
    const { market } = await fakeSession("void").feed.snapshot();
    expect(plate(market).report).toContain("fresh prices");
    const result = { ...market.results[0], voidReason: 2 as const };
    expect(plate({ ...market, results: [result] }).report).toContain("timed out");
  });
  it("retires each hint independently and permanently", () => {
    const seen = dismiss(dismiss(hints, "scale"), "scale");
    expect(seen).toEqual(["strip", "trade"]);
    expect(dismiss(seen, "trade")).toEqual(["strip"]);
    expect(hints).toHaveLength(3);
  });
  it("round-trips an account recording without rounding or carrying later checkpoints back", () => {
    const log = capture({ program: "p", market: "m", bots: [] });
    const a = sample(25),
      b = sample(49);
    log.append({ market: a, slot: 21n }, 0, []);
    log.append({ market: b, slot: 72n }, 2000);
    const copy = Array.from(frames(decode(encode(log.data))));
    expect(copy[0].snapshot.market).toEqual(a);
    expect(copy[1].snapshot).toEqual({ market: b, slot: 72n });
    expect(copy[1].ms).toBe(2000);
    expect(() => decode("<html>")).toThrow();
  });
  it("resumes a saved payment after a lost response and never sends it twice", async () => {
    const session = fakeSession("live");
    const account = await session.device(true);
    if (!account) throw Error();
    const { game, journal, owner } = account;
    const player = await new JoinGame(game).run(owner);
    const request = { owner, id: "A", destination: "dest", amount: SHARE, rejoin: true };
    const send = game.actions.withdraw.bind(game.actions);
    let sends = 0;
    game.actions.withdraw = async (...args) => {
      sends++;
      await send(...args);
      throw Error("offline");
    };
    await expect(new CashOut(game, journal).run(request)).rejects.toThrow("offline");
    const saved = await journal.load();
    if (!saved?.pending) throw Error();
    expect((await new CashOut(game, journal).run(saved)).stage).toBe("done");
    expect((await game.store.tradeState(owner)).player.balance).toBe(player.balance - SHARE);
    expect(sends).toBe(1);
  });
});

it("keeps warm-up ticks out of the season measurements", () => {
  const a = { ...sample(5), phase: "idle" as const, seasonId: 0n, seasonSamples: 0n, filled: 0 };
  const b = { ...a, meter: sample(6).meter };
  const view = observe(observe(undefined, a), b);
  expect(view.points.length).toBe(1);
  expect(view.changes).toBe(0n);
  expect(plate(b).real).toBeNull();
});

it("posts only the owner on join and only the transaction for a relay", async () => {
  const { post } = await import("./device");
  const send = vi.spyOn(globalThis, "fetch");
  try {
    send.mockResolvedValueOnce(Response.json({ signature: null }));
    expect(await post("join", { owner: "owner" })).toBeNull();
    expect(send).toHaveBeenLastCalledWith(
      "/api/join",
      expect.objectContaining({ method: "POST", body: '{"owner":"owner"}' }),
    );
    send.mockResolvedValueOnce(Response.json({ signature: "signature" }));
    expect(await post("withdraw", { transaction: "packet" })).toBe("signature");
    expect(send).toHaveBeenLastCalledWith(
      "/api/withdraw",
      expect.objectContaining({ body: '{"transaction":"packet"}' }),
    );
    send.mockResolvedValueOnce(
      Response.json({ error: "limit", retryAfterSeconds: 39 }, { status: 429 }),
    );
    await expect(post("join", { owner: "owner" })).rejects.toThrow("39 seconds");
    send.mockResolvedValueOnce(Response.json({ error: "sponsor" }, { status: 503 }));
    await expect(post("rejoin", { transaction: "packet" })).rejects.toThrow("sponsor is out");
  } finally {
    send.mockRestore();
  }
});

it("can open, lock, settle and trade the next practice season", async () => {
  const session = fakeSession("idle");
  const device = await session.device(true);
  if (!device) throw Error();
  const { game, owner } = device;
  await new JoinGame(game).run(owner);
  vi.useFakeTimers();
  const stop = session.feed.subscribe(
    () => {},
    () => {},
  );
  try {
    const buy = await game.actions.buy(owner, "storm", 10n * SHARE, 0n);
    expect((await session.feed.snapshot()).market.seasonId).toBe(buy.seasonId);
    vi.advanceTimersByTime(90000);
    expect(plate((await session.feed.snapshot()).market).phase).toBe("locked");
    vi.advanceTimersByTime(32000);
    const report = plate((await session.feed.snapshot()).market);
    expect(report.result?.bell).toBe(106);
    vi.advanceTimersByTime(4600);
    const state = await game.store.tradeState(owner);
    expect(state.player.storm).toBe(0n);
    expect(state.player.balance).toBeGreaterThan(990n * SHARE);
    expect((await game.actions.buy(owner, "calm", SHARE, 0n)).seasonId).toBe(buy.seasonId + 1n);
  } finally {
    stop();
    vi.useRealTimers();
  }
});

it.each(["storm", "calm"] as const)(
  "moves the %s pool against the displayed minimum before execution in refused",
  async (side) => {
    const session = fakeSession("refused");
    const device = await session.device(true);
    if (!device) throw Error();
    const { game, owner } = device;
    const player = await new JoinGame(game).run(owner);
    const amount = 10n * SHARE;
    const before = card((await session.feed.snapshot()).market, player, side, amount);
    const minimum = (before.out * 99n) / 100n;
    await expect(game.actions.buy(owner, side, amount, minimum)).rejects.toMatchObject({
      code: "Slippage",
    });
    const after = card((await session.feed.snapshot()).market, player, side, amount);
    expect(after.out).toBeLessThan(minimum);
    expect(after.price).toBeGreaterThan(before.price);
    await expect(
      game.actions.buy(owner, side, amount, (after.out * 99n) / 100n),
    ).resolves.toMatchObject({ out: after.out });
  },
);

it("M3-04 rebuilds missing seconds from checkpoints after a gap", () => {
  const start = sample(105);
  const end = sample(705);
  const before = observe(undefined, start);
  const after = observe(before, end);
  expect(after.points).toEqual(observe(undefined, end).points);
  expect(after.changes).toBe(before.changes + end.meter.priceChanges - start.meter.priceChanges);
  expect(observe(after, sample(706)).points.at(-1)?.checkpoint).toBe(false);
});

it("M3-18 draws the bell after its last fractional move", async () => {
  const { market } = await fakeSession("result").feed.snapshot();
  const marker = vi.fn();
  const pen = new Proxy(
    { translate: marker },
    {
      get: (target, key) => Reflect.get(target, key) ?? (() => {}),
    },
  ) as unknown as CanvasRenderingContext2D;
  vi.stubGlobal("Path2D", class {});
  try {
    drawStrip(pen, 1200, 100, observe(undefined, market), true);
    expect(marker).toHaveBeenLastCalledWith((market.results[0].bell + 1) * 10, 0);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("M3-04 preserves ticks before the interrupted second", () => {
  const prior = observe(observe(undefined, sample(55)), sample(56));
  let live = prior;
  for (let i = 57; i <= 106; i++) live = observe(live, sample(i));
  const trace = observe(live, sample(707));
  expect(trace.points.slice(0, prior.points.length)).toEqual(prior.points);
  expect(trace.points.at(-1)).toEqual(observe(undefined, sample(707)).points.at(-1));
});

it("retains live detail when the next snapshot includes ticks after the season", async () => {
  let live = observe(undefined, sample(0));
  for (let i = 1; i <= 1175; i++) live = observe(live, sample(i));
  const { market } = await fakeSession("result").feed.snapshot();
  const final = {
    ...market,
    meter: {
      ...market.meter,
      samples: market.meter.samples + 40n,
      priceChanges: 99999n,
      prevPrice: 1n,
    },
  };
  const end = observe(live, final);
  expect(end.points.slice(0, live.points.length)).toEqual(live.points);
  expect(end.points.slice(-2)).toEqual(observe(undefined, market).points.slice(-2));
  expect(end.points.slice(live.points.length).every((p) => p.checkpoint)).toBe(true);
  expect(end.changes).toBeGreaterThanOrEqual(live.changes);
  expect(end.changes).toBeLessThanOrEqual(live.changes + 25n);
  expect(end.exact).toBe(false);
  expect(observe(end, final).points).toEqual(end.points);
});

it("FINAL-08 values two 250 DEW buys as sequential sales but quotes buttons independently", () => {
  const base = sample(100);
  let market = {
    ...base,
    stormReserve: 1000n * SHARE,
    calmReserve: 1000n * SHARE,
    collateral: 1000n * SHARE,
    config: { ...base.config, feePpm: 20000n },
  };
  let player = emptyPlayer("owner");
  for (const side of ["storm", "calm"] as const) {
    const q = quoteBuy(market, player, market.lastAt, side, 250n * SHARE);
    if (!q.ok) throw Error(q.error);
    market = { ...market, ...q };
    player = {
      ...player,
      seasonId: q.seasonId,
      [side]: q.out,
      balance: player.balance - 250n * SHARE,
      invested: player.invested + 250n * SHARE,
    };
  }
  expect([player.storm, player.calm]).toEqual([441787148n, 535995287n]);
  const position = holding(market, player);
  expect(position.sells.reduce((sum, { quote }) => sum + (quote.ok ? quote.out : 0n), 0n)).toBe(
    423079360n,
  );
  expect(position.value).toBe(480199998n);
  expect(position.profit).toBe(-19800002n);
});

it("FINAL-07 tracks quoteBuy through the pending second and the opening multiplier", async () => {
  const { market } = await fakeSession("result").feed.snapshot();
  const idle = {
    ...market,
    config: { ...market.config, strikeMulPpm: 1300000n },
    meter: { ...market.meter, n: 1, secondSum: 9000000000n },
  };
  const line = plate(idle).line;
  for (const now of [idle.lastAt, idle.lastAt + 1n]) {
    const quote = quoteBuy(idle, emptyPlayer("buyer"), now, "storm", 10n * SHARE);
    if (!quote.ok) throw Error(quote.error);
    expect(plate(idle, now).ticketLine).toBe(sigmaBps(quote.strike));
    expect(plate(idle, now).line).toBe(line);
  }
  expect(plate(idle).ticketLine).not.toBe(plate(idle, idle.lastAt + 1n).ticketLine);
});
