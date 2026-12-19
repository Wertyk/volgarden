import {
  forecastPayout,
  MAX_U64,
  type MarketView,
  type PlayerView,
  PPM,
  quoteBuy,
  quoteSell,
  SHARE,
  stormPricePpm,
} from "@volgarden/domain";
import * as fc from "fast-check";
import { expect, it } from "vitest";
import { market, player } from "../../domain/test/fixtures";
import { Meteorologist } from "../src";
import { roster, season, seeded } from "./season";

it("only suggests executable, pool-sized orders across market states", async () => {
  await fc.assert(
    fc.property(
      fc.record({
        collateral: fc.bigInt({ min: 100n * SHARE, max: MAX_U64 }),
        storm: fc.integer({ min: 0, max: 9999 }),
        calm: fc.integer({ min: 0, max: 9999 }),
        time: fc.integer({ min: 0, max: 120 }),
        fee: fc.integer({ min: 0, max: 999999 }),
        variance: fc.bigInt({ min: 0n, max: 400000000n }),
        balance: fc.bigInt({ min: 0n, max: MAX_U64 }),
        seed: fc.integer(),
        held: fc.boolean(),
        idle: fc.boolean(),
      }),
      (a) => {
        const storm = (a.collateral * BigInt(a.storm)) / 10000n;
        const calm = (a.collateral * BigInt(a.calm)) / 10000n;
        const m: MarketView = {
          ...market,
          phase: a.idle ? "idle" : "live",
          lastAt: market.openedAt + BigInt(a.time),
          meter: { ...market.meter, publishedAt: market.openedAt + BigInt(a.time) },
          sumSq: a.variance,
          stormReserve: a.collateral - storm,
          calmReserve: a.collateral - calm,
          collateral: a.collateral,
          openPositions: 1,
          config: { ...market.config, feePpm: BigInt(a.fee) },
        };
        const p: PlayerView = {
          ...player,
          seasonId: 1n,
          balance: a.balance,
          storm: a.held ? storm : 0n,
          calm: a.held ? calm : 0n,
        };
        const random = seeded(a.seed);
        for (const { strategy } of roster) {
          const intent = strategy(m, p, random);
          if (!intent) continue;
          const { amount, side, kind } = intent;
          const size = a.idle ? m.config.seedMax : m.collateral;
          expect(amount * 100n >= size && amount * 100n <= 6n * size).toBe(true);
          expect((kind === "buy" ? quoteBuy : quoteSell)(m, p, m.lastAt, side, amount).ok).toBe(
            true,
          );
        }
      },
    ),
    { numRuns: 1000 },
  );
});

it("the maker closes a fraction of a tradable edge, sells the wrong side first and waits inside the spread", () => {
  const m = { ...market, lastAt: 149n, sumSq: 55n * market.strike };
  const maker = Meteorologist(m, player, seeded(10));
  if (maker?.kind !== "buy") throw Error("Missing buy");
  const q = quoteBuy(m, player, m.lastAt, maker.side, maker.amount);
  if (!q.ok) throw Error(q.error);
  const gap = forecastPayout(m, 50n).stormPpm - stormPricePpm(m);
  const move = stormPricePpm({ ...m, ...q }) - stormPricePpm(m);
  expect(move * 3n).toBeGreaterThanOrEqual(gap);
  expect(move * 2n).toBeLessThanOrEqual(gap);
  const shares = 200n * SHARE;
  const inventory = { ...player, calm: shares, seasonId: m.seasonId };
  expect(
    Meteorologist(
      { ...m, calmReserve: m.calmReserve - shares, openPositions: 1 },
      inventory,
      seeded(10),
    ),
  ).toMatchObject({ kind: "sell", side: "calm" });
  expect(Meteorologist({ ...m, sumSq: 51n * market.strike }, player, seeded(10))).toBeNull();
});

it.each([3_000_000n, 200_000n])(
  "moves with sustained shaking at %s before the lock",
  async (rate) => {
    for (let seed = 1; seed <= 20; seed++) {
      const s = season(seeded(seed));
      for (let ms = 0; ms < 60000; ms += 100) {
        await s.step(ms, { sumSq: BigInt(1 + Math.floor(ms / 1000)) * rate });
      }
      const price = stormPricePpm(s.market);
      if (rate > market.strike) expect(price).toBeGreaterThan(600000n);
      else expect(price).toBeLessThan(400000n);
      await s.step(90000);
      expect(s.trades.at(-1)?.at).toBeLessThan(60000);
    }
  },
);

it("limits gross spend across a season independently of sales and collateral growth", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer(),
      fc.integer({ min: 100, max: 5000 }),
      fc.integer({ min: 0, max: 5 }),
      async (seed, dew, rate) => {
        const opening = BigInt(dew) * SHARE;
        const s = season(seeded(seed), opening);
        for (let i = 0; i < 90; i++)
          await s.step(i * 1000, { sumSq: BigInt((i + 1) * rate) * PPM });
        const gross = s.players.reduce((sum, p) => sum + p.invested, 0n);
        expect(gross * 100n).toBeLessThanOrEqual(opening * 60n);
        for (const { amount, collateral } of s.trades) {
          expect(amount * 100n >= collateral && amount * 100n <= 6n * collateral).toBe(true);
        }
      },
    ),
  );
});

it("trades at irregular intervals through a reversal, with the maker most active", async () => {
  const random = seeded(533);
  const history = [];
  for (let run = 0; run < 30; run++) {
    const s = season(random);
    for (let ms = 0; ms < 90000; ms += 100) {
      const seconds = BigInt(Math.floor(ms / 1000) + 1);
      const sumSq = seconds <= 20n ? seconds * 2300000n : 46000000n + (seconds - 20n) * 100000n;
      await s.step(ms, { sumSq });
    }
    expect(s.trades.length).toBeGreaterThanOrEqual(15);
    expect(s.trades.length).toBeLessThanOrEqual(25);
    const intervals = s.trades.slice(1).map((t, i) => t.at - s.trades[i].at);
    expect(new Set(intervals).size).toBeGreaterThan(5);
    history.push(...s.trades);
  }
  const makerTrades = history.filter((t) => t.owner === "Meteorologist");
  for (const { owner } of roster) {
    const trades = history.filter((t) => t.owner === owner);
    expect(new Set(trades.map((t) => t.kind))).toEqual(new Set(["buy", "sell"]));
    if (owner !== "Meteorologist") expect(trades.length).toBeLessThan(makerTrades.length);
  }
});

it.each([2000000n, 500000n])(
  "follows a minute at rate %s with the live SOL fee and strike multiplier",
  async (rate) => {
    for (let seed = 1; seed <= 20; seed++) {
      const s = season(seeded(seed * 10101));
      const config = { ...s.market.config, feePpm: 20000n, strikeMulPpm: 850000n };
      const meter = { ...market.meter, rate: 1176471n };
      for (let ms = 0; ms < 90000; ms += 100) {
        const seconds = BigInt(Math.floor(ms / 1000) + 1);
        const sumSq =
          seconds <= 60n ? seconds * rate : 60n * rate + (seconds - 60n) * market.strike;
        await s.step(ms, { config, meter, sumSq });
      }
      const price = stormPricePpm(s.market);
      if (rate > market.strike) expect(price).toBeGreaterThan(600000n);
      else expect(price).toBeLessThan(400000n);
    }
  },
);
