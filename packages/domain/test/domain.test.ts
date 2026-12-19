import * as fc from "fast-check";
import { expect, expectTypeOf, it } from "vitest";
import vectors from "../../../crates/domain/vectors/market.json";
import {
  forecastPayout,
  impliedRate,
  openingMeter,
  openingRate,
  payoutPpm,
  phaseAt,
  positionValue,
  quoteBuy,
  quoteHarvest,
  quoteSell,
  realisedRate,
  samplePrice,
  settlement,
  sigmaBps,
  stormPricePpm,
  strike,
} from "../src";
import { market, player, result } from "./fixtures";

it.each(vectors)("Rust $kind %#", ({ kind, input, expected }) => {
  const read = (key: string) => BigInt(Reflect.get(input, key) as string);
  const check = (fields: Record<string, bigint | number | string | boolean>) =>
    expect(
      Object.fromEntries(
        Object.entries(fields).map(([k, v]) => [k, typeof v === "boolean" ? v : String(v)]),
      ),
    ).toEqual(expected);
  const holdings = () => ({ storm: read("storm"), calm: read("calm") });
  const pool = () => ({
    stormReserve: read("storm_reserve"),
    calmReserve: read("calm_reserve"),
    collateral: read("collateral"),
  });
  switch (kind) {
    case "quote_buy":
    case "quote_sell": {
      const m = {
        ...market,
        ...pool(),
        openPositions: 1,
        config: { ...market.config, feePpm: read("fee_ppm") },
      };
      const p = { ...player, ...holdings(), balance: read("balance"), seasonId: 1n };
      const side = input.side === "Storm" ? "storm" : "calm";
      const q =
        kind === "quote_buy"
          ? quoteBuy(m, p, 100n, side, read("amount"))
          : quoteSell(m, p, 100n, side, read("shares"));
      return check(
        q.ok
          ? {
              out: q.out,
              fee: q.fee,
              storm_reserve: q.stormReserve,
              calm_reserve: q.calmReserve,
              collateral: q.collateral,
            }
          : { error: q.error },
      );
    }
    case "payout_ppm": {
      const { stormPpm, calmPpm } = payoutPpm(read("v"), read("k"));
      return check({ storm_ppm: stormPpm, calm_ppm: calmPpm });
    }
    case "payout":
      return check({ amount: positionValue(holdings(), read("storm_ppm")) });
    case "strike":
      return check({ k: strike(read("rate"), read("strike_mul_ppm")) });
    case "settlement": {
      const s = settlement(
        {
          ...market,
          ...pool(),
          strike: read("k"),
          coveredSeconds: Number(read("covered_seconds")),
          openPositions: Number(read("open_positions")),
          filled: 120,
          checkpoints: Array.from({ length: 120 }, (_, i) => ({
            price: 1n,
            sumSq: BigInt(input.sum_sq_90_to_119?.[i - 90] ?? 0),
          })),
        },
        read("randomness_u64"),
        !!input.timeout,
      );
      return check({
        v: s.rate,
        bell: s.bell,
        void: s.void,
        void_reason: s.voidReason,
        escrow: s.escrow,
        pool: s.pool,
        storm_ppm: s.stormPpm,
        calm_ppm: s.calmPpm,
      });
    }
    case "harvest": {
      const h = quoteHarvest(
        {
          ...player,
          ...holdings(),
          seasonId: 1n,
          invested: read("invested"),
          balance: read("balance"),
          proceeds: read("proceeds"),
        },
        {
          ...result,
          stormPpm: read("storm_ppm"),
          escrow: read("escrow"),
          openPositions: Number(read("open_positions")),
        },
        read("treasury"),
      );
      if (!h.ok) throw Error(h.error);
      return check({
        amount: h.amount,
        balance: h.balance,
        escrow: h.escrow,
        open_positions: h.openPositions,
        pnl: h.pnl,
        treasury: h.treasury,
      });
    }
    case "opening": {
      const config = {
        ...market.config,
        rateWindow: Number(read("rate_window")),
        strikeMulPpm: read("strike_mul_ppm"),
      };
      let meter = { ...market.meter, samples: 0n, measuredSeconds: 0, n: 0, rate: 0n };
      for (let i = -read("flat_seconds"); i <= 0n; i++)
        meter = samplePrice(meter, i, read("initial_price"), config.rateWindow);
      for (const [t, p] of input.ticks ?? [])
        meter = samplePrice(
          meter,
          BigInt(t),
          BigInt(p),
          config.rateWindow,
          BigInt(t) + read("publication_offset"),
        );
      const m = { ...market, phase: "idle" as const, lastAt: meter.lastTickAt, meter, config };
      const q = quoteBuy(m, player, read("buy_at"), "storm", 1000000n);
      if (q.ok) meter = openingMeter(m, read("buy_at"));
      const stats = {
        published_at: meter.publishedAt,
        second_closed: meter.secondClosed,
        measured_seconds: meter.measuredSeconds,
        rate: meter.rate,
        n: meter.n,
        second_sum: meter.secondSum,
      };
      return check(
        q.ok
          ? {
              ...stats,
              opening_rate: openingRate(m, read("buy_at")),
              k: q.strike,
              opened_at: q.openedAt,
            }
          : { ...stats, error: q.error },
      );
    }
    default:
      throw Error(kind);
  }
});

it("round trips preserve the product and never create DEW", () => {
  fc.assert(
    fc.property(
      fc.bigInt({ min: 100_000_000n, max: 9_000_000_000_000_000_000n }),
      fc.bigInt({ min: 100_000n, max: 1_000_000_000_000n }),
      fc.bigInt({ min: 0n, max: 500000n }),
      fc.constantFrom("storm" as const, "calm" as const),
      (seed, amount, feePpm, side) => {
        const m = {
          ...market,
          calmReserve: seed,
          stormReserve: seed,
          collateral: seed,
          config: { ...market.config, feePpm },
        };
        const q = quoteBuy(m, { ...player, balance: amount }, 100n, side, amount);
        if (!q.ok) throw Error(q.error);
        const s = quoteSell(
          { ...m, ...q, openPositions: 1 },
          { ...player, balance: 0n, seasonId: 1n, [side]: q.out },
          101n,
          side,
          q.out,
        );
        if (!s.ok) throw Error(s.error);
        expect(q.stormReserve * q.calmReserve).toBeGreaterThanOrEqual(seed * seed);
        expect(s.stormReserve * s.calmReserve).toBeGreaterThanOrEqual(
          q.stormReserve * q.calmReserve,
        );
        expect(s.out + s.fee + q.fee).toBeLessThanOrEqual(amount);
        expect(s.out + s.fee + q.fee + s.collateral).toBe(amount + seed);
      },
    ),
    { numRuns: 500 },
  );
});

it("handles the clock boundaries, drift, price, rates and forecast", () => {
  expect(
    phaseAt({ ...market, phase: "idle", meter: { ...market.meter, measuredSeconds: 299 } }, 100n),
  ).toEqual({ phase: "warmingUp", secondsLeft: 1n });
  expect(phaseAt(market, 189n)).toEqual({ phase: "trading", secondsLeft: 1n });
  expect(phaseAt({ ...market, lastAt: 190n }, 189n)).toEqual({ phase: "locked", secondsLeft: 30n });
  expect(phaseAt({ ...market, phase: "drawing" }, 235n)).toEqual({
    phase: "drawing",
    secondsLeft: 585n,
  });
  const m = { ...market, sumSq: 20_000_000n, calmReserve: market.stormReserve * 4n };
  expect(stormPricePpm(m)).toBe(800000n);
  expect(positionValue({ storm: 5n, calm: 10n }, m)).toBe(6n);
  expect(impliedRate(m.strike, 800000n)).toBe(2_000_000n);
  expect(impliedRate(m.strike, 1000000n)).toBeNull();
  expect(realisedRate(m, 10n)).toBe(2_000_000n);
  expect(forecastPayout(m, 10n)).toEqual(
    payoutPpm((40000000n + 191n * (80000000n / 70n)) / 211n, m.strike),
  );
  expect(sigmaBps(1_000_000_000_000n)).toBeCloseTo(109.5445);
});

it("stages automatic harvest before opening, checks overflows and rejects stale prices", () => {
  const m = { ...market, phase: "idle" as const, results: [result] };
  const p = { ...player, seasonId: 1n, storm: 1000000n, balance: 0n };
  expect(quoteBuy(m, p, 101n, "storm", 500000n)).toMatchObject({ ok: true, harvested: 500000n });
  expect(quoteBuy(m, p, 106n, "storm", 500000n)).toEqual({ ok: false, error: "StalePrice" });
  expect(
    quoteBuy({ ...market, collateral: 2n ** 64n - 1n }, player, 101n, "storm", 500000n),
  ).toEqual({ ok: false, error: "Overflow" });
});

it("frees the next result slot only on the last automatic harvest", () => {
  const m = { ...market, phase: "idle" as const, seasonId: 32n, results: [result] };
  const p = { ...player, seasonId: 1n, storm: 2n };
  expect(quoteBuy(m, p, 100n, "calm", 10000n)).toMatchObject({
    ok: true,
    seasonId: 33n,
    harvested: 1n,
  });
  expect(
    quoteBuy({ ...m, results: [{ ...result, openPositions: 2 }] }, p, 100n, "calm", 10000n),
  ).toEqual({ ok: false, error: "SlotOccupied" });
  expect(quoteBuy(m, p, 100n, "calm", 10000n, 99999n)).toEqual({ ok: false, error: "Slippage" });
});

it("rejects amounts and limits outside u64 instead of encoding a truncated instruction", () => {
  expect(quoteBuy(market, player, 100n, "storm", 2n ** 64n)).toEqual({
    ok: false,
    error: "Overflow",
  });
  expect(quoteBuy(market, player, 100n, "storm", 10000n, -1n)).toEqual({
    ok: false,
    error: "Overflow",
  });
  expect(quoteSell(market, player, 100n, "storm", 2n ** 64n)).toEqual({
    ok: false,
    error: "Overflow",
  });
});

it("checks the publication age when opening even if the last tick just arrived", () => {
  const m = { ...market, phase: "idle" as const, meter: { ...market.meter, publishedAt: 95n } };
  expect(quoteBuy(m, player, 100n, "calm", 10000n).ok).toBe(true);
  expect(quoteBuy(m, player, 101n, "calm", 10000n)).toEqual({ ok: false, error: "StalePrice" });
});

it("previews the last observed second before warm-up and strike checks", () => {
  const meter = { ...market.meter, measuredSeconds: 299, n: 299, rate: 0n, secondSum: 3000000000n };
  const m = { ...market, phase: "idle" as const, meter };
  expect(phaseAt(m, 101n)).toEqual({ phase: "idle", secondsLeft: 0n });
  const q = quoteBuy(m, player, 101n, "storm", 10000n);
  expect(q).toMatchObject({ ok: true, strike: 10000000n });
  const ticked = samplePrice(meter, 101n, meter.prevPrice, 600);
  expect(quoteBuy({ ...m, meter: ticked }, player, 101n, "storm", 10000n)).toEqual(q);
  expect(meter.measuredSeconds).toBe(299);
});

it("uses the opening deadline even for a delayed draw", () => {
  const m = { ...market, phase: "drawing" as const, bellRequestedAt: 819n };
  expect(phaseAt(m, 819n)).toEqual({ phase: "drawing", secondsLeft: 1n });
  expect(phaseAt(m, 820n).secondsLeft).toBe(0n);
  expect(phaseAt({ ...m, lastAt: 821n }, 819n).secondsLeft).toBe(0n);
  for (const phase of ["live", "drawing"] as const) {
    for (const coveredSeconds of [0, 100]) {
      const settled = settlement({ ...m, phase, coveredSeconds, lastAt: 820n }, 13n);
      expectTypeOf(settled.voidReason).toEqualTypeOf<typeof result.voidReason>();
      expect(settled).toMatchObject({ void: true, voidReason: 2, bell: 0, stormPpm: 500000n });
    }
  }
});

it("requires a fresh observation after a gap before accepting a changed price", () => {
  const m = { ...market, phase: "idle" as const };
  const tick = samplePrice(m.meter, 105n, 10100n, 600);
  expect(quoteBuy(m, player, 105n, "calm", 10000n)).toEqual({ ok: false, error: "StalePrice" });
  const q = quoteBuy({ ...m, meter: tick }, player, 105n, "calm", 10000n);
  expect(q.ok).toBe(true);
  expect(
    quoteBuy({ ...m, meter: samplePrice(tick, 105n, 10200n, 600) }, player, 105n, "calm", 10000n),
  ).toEqual(q);
});
it("forward fills the last observed checkpoint through the drawn second", () => {
  const checkpoints = Array.from({ length: 120 }, (_, i) => ({
    price: 1n,
    sumSq: i === 99 ? 120000n : 0n,
  }));
  const m = { ...market, coveredSeconds: 100, filled: 100, checkpoints };
  expect(settlement(m, 29n)).toMatchObject({ bell: 119, rate: 1000n });
  expect(settlement({ ...m, checkpoints: checkpoints.slice(0, 100) }, 29n).rate).toBe(1000n);
});

it("keeps the accepted publication and pending sum when a tick is stale", () => {
  const meter = { ...market.meter, secondSum: 12345n };
  for (const age of [-3n, -2n, 5n, 6n]) {
    const next = samplePrice(meter, 101n, 101n, 600, 101n - age);
    if (age < -2n || age > 5n) expect(next).toEqual({ ...meter, staleTicks: 1n });
    else
      expect(next).toMatchObject({
        prevPrice: 101n,
        publishedAt: 101n - age,
        measuredSeconds: 301,
      });
  }
});
