import { refusalMessage } from "@volgarden/application";
import {
  hasPosition,
  impliedRate,
  isFresh,
  MAX_U64,
  type MarketView,
  max,
  min,
  openingRate,
  type PlayerView,
  PPM,
  payoutPpm,
  phaseAt,
  positionValue,
  quoteBuy,
  quoteHarvest,
  quoteSell,
  realisedRate,
  SEASON_SECONDS,
  type SeasonResultView,
  SHARE,
  type Side,
  settlementDeadline,
  sigmaBps,
  stormPricePpm,
  strike,
  TRADE_SECONDS,
} from "@volgarden/domain";

export const hints = ["strip", "scale", "trade"] as const;
export type Hint = (typeof hints)[number];
export function dismiss(active: readonly Hint[], used: Hint) {
  return active.filter((item) => item !== used);
}

export const sides = ["calm", "storm"] as const;
export const names = { storm: "Storm", calm: "Calm" };
export function shortAddress(address: string) {
  return `${address.slice(0, 4)}…${address.slice(-3)}`;
}
export function format(value: bigint, digits = 2) {
  const magnitude = value < 0n ? -value : value;
  const fraction = (magnitude % SHARE).toString().padStart(6, "0").slice(0, digits);
  return (
    (value < 0n ? "−" : "") +
    (magnitude / SHARE).toLocaleString("en-US") +
    (fraction ? `.${fraction}` : "")
  );
}
export function signed(value: bigint) {
  return (value > 0n ? "+" : "") + format(value);
}
export function seasonProfit(player: PlayerView, value: bigint) {
  return value + player.proceeds - player.invested;
}
export function shareResult(player: PlayerView, result: SeasonResultView, site: string) {
  if (result.void || result.seasonId !== player.seasonId) return null;
  const profit = seasonProfit(player, positionValue(player, result.stormPpm));
  if (profit <= 0n) return null;
  const gain = format(profit, profit < SHARE / 100n ? 6 : 2);
  return `I read the storm right: +${gain} DEW on VolGarden, season ${result.seasonId}. Guess how hard it shakes → ${site}`;
}
// Round only for display. Quotes and settlement always keep their full precision.
export function displayedPair(stormPpm: bigint) {
  const cent = PPM / 100n;
  const rounded = ((stormPpm + cent / 2n) / cent) * cent;
  return { storm: format(rounded), calm: format(PPM - rounded) };
}
export function amountOf(input: string) {
  if (!/^\d{1,14}(?:\.\d{1,6})?$/.test(input)) return 0n;
  const [whole, fraction = ""] = input.split(".");
  const amount = BigInt(whole) * SHARE + BigInt(fraction.padEnd(6, "0"));
  return amount <= MAX_U64 ? amount : 0n;
}

export function specimen(owner: string) {
  let seed = 2166136261;
  for (const char of owner) seed = Math.imul(seed ^ char.charCodeAt(0), 16777619) >>> 0;
  return { seed, petals: 7 + (seed % 6), lean: ((seed % 23) - 11) / 100, branches: 2 + (seed % 3) };
}

export function emptyPlayer(owner: string): PlayerView {
  return {
    owner,
    balance: 1000n * SHARE,
    seasonId: 0n,
    storm: 0n,
    calm: 0n,
    invested: 0n,
    proceeds: 0n,
    pnl: 0n,
    seasonsPlayed: 0n,
    bestSeason: 0n,
    realized: 0n,
    priorBest: 0n,
  };
}
function seasonReport(result: SeasonResultView, line: number) {
  if (result.void) {
    const reason =
      result.voidReason === 1 ? "Fewer than 100 seconds had fresh prices." : "The bell timed out.";
    return `VOID · ${reason} Both sides pay 0.50.`;
  }
  const { storm, calm } = displayedPair(result.stormPpm);
  const actual = sigmaBps(result.rate).toFixed(1);
  return `It shook ${actual} — the line was ${line.toFixed(1)}. Storm pays ${storm}, Calm ${calm}.`;
}

// An uncovered current second can still get its first tick. Once filled,
// it has already been counted in coveredSeconds.
function missingCoverage(m: MarketView) {
  const used = max(BigInt(m.filled), m.lastAt - m.openedAt);
  return m.phase !== "idle" && BigInt(m.coveredSeconds) + max(0n, SEASON_SECONDS - used) < 100n;
}

export function voidPending(m: MarketView) {
  return m.phase !== "idle" && (missingCoverage(m) || m.lastAt >= settlementDeadline(m));
}

// Only the observed chain clock can certify a post-trading position.
export function tradingEnded(m: Pick<MarketView, "phase" | "lastAt" | "openedAt">) {
  return m.phase !== "live" || m.lastAt >= m.openedAt + TRADE_SECONDS;
}

export function plate(m: MarketView, now = m.lastAt) {
  const { phase, secondsLeft } = phaseAt(m, now);
  const result = m.results.find((r) => r.seasonId === m.seasonId);
  const elapsed = min(SEASON_SECONDS, max(1n, m.lastAt - m.openedAt + 1n));
  const idle = m.phase === "idle";
  const ticketStrike = idle ? strike(openingRate(m, now), m.config.strikeMulPpm) : m.strike;
  const k = result?.strike ?? ticketStrike;
  const rate = result && !result.void ? result.rate : realisedRate(m, elapsed);
  const measured = !!m.seasonSamples && (!idle || !!result);
  const real = measured ? sigmaBps(rate) : null;
  const implied = impliedRate(k, stormPricePpm(m));
  const expected = idle || implied === null ? null : sigmaBps(implied);
  const line = sigmaBps(k);
  const ratio = (real ?? 0) / line;
  const voided = result?.void ?? voidPending(m);
  const projected = voided
    ? PPM / 2n
    : (result?.stormPpm ?? (measured ? payoutPpm(rate, k).stormPpm : null));
  const paused =
    !m.meter.samples ||
    m.meter.prevPrice <= 0n ||
    m.lastAt - m.meter.lastTickAt > 1n ||
    !isFresh(m.lastAt, m.meter.publishedAt);
  let title: string;
  switch (phase) {
    case "trading":
      title = "Trading open";
      break;
    case "locked":
      title = secondsLeft ? "Trading closed" : "Waiting for the draw";
      break;
    case "drawing":
      title = "Drawing the bell";
      break;
    case "warmingUp":
      title = "Warming up";
      break;
    case "idle":
      title = "Between seasons";
  }
  if (!result && voided && phase !== "trading") title = "Awaiting settlement";
  let tabTitle = title;
  if (result) tabTitle = result.void ? "VOID" : "Season settled";
  else if (phase === "trading") tabTitle = `${secondsLeft}s left`;
  else if (phase === "locked" && secondsLeft && !voided)
    tabTitle = `Closed · ${secondsLeft}s to draw`;
  return {
    phase,
    title,
    tabTitle,
    secondsLeft: Number(secondsLeft),
    result,
    paused,
    voided,
    report: result
      ? seasonReport(result, line)
      : voided
        ? missingCoverage(m)
          ? "Too many prices are missing, so both sides will pay 0.50."
          : "The bell timed out, so both sides will pay 0.50."
        : null,
    real,
    expected,
    line,
    ticketLine: sigmaBps(ticketStrike),
    ratio,
    projected,
    canTrade: phase === "trading" || phase === "idle",
    season: idle ? m.seasonId + 1n : m.seasonId,
  };
}
export function card(
  m: MarketView,
  player: PlayerView | undefined,
  side: Side,
  amount: bigint,
  now = m.lastAt,
) {
  const model = plate(m, now);
  const q = m.phase === "idle" ? PPM / 2n : stormPricePpm(m);
  const price = side === "storm" ? q : PPM - q;
  const label = displayedPair(q)[side];
  const quote = quoteBuy(m, player ?? emptyPlayer(""), now, side, amount);
  const out = quote.ok ? quote.out : 0n;
  const share = model.projected;
  const atBell =
    share === null || m.phase === "idle"
      ? null
      : (out * (side === "storm" ? share : PPM - share)) / PPM;
  return { price, label, out, atBell, reason: quote.ok ? null : refusalMessage(quote.error) };
}
export function playerBalance(m: MarketView, player: PlayerView) {
  const result = m.results.find((r) => r.seasonId === player.seasonId);
  const harvest = quoteHarvest(player, result, m.treasury);
  return {
    available: harvest.ok ? harvest.balance : player.balance,
    updating:
      !harvest.ok &&
      (harvest.error === "InsufficientEscrow" || harvest.error === "InvalidPositionCount"),
  };
}

export function holding(m: MarketView, player: PlayerView, now = m.lastAt) {
  const result = m.results.find((r) => r.seasonId === player.seasonId);
  const sells = sides
    .filter((side) => player[side] > 0n)
    .map((side) => ({
      side,
      shares: player[side],
      quote: quoteSell(m, player, now, side, player[side]),
    }));
  const fixed = !result && player.seasonId === m.seasonId && voidPending(m);
  // Buttons quote the first sale. For the total, liquidate in display order
  // (Calm first), trying the reverse order if a small leg cannot sell first.
  function liquidation() {
    for (const { side, quote } of sells) {
      if (!quote.ok) continue;
      if (sells.length === 1) return quote.out;
      const other = side === "calm" ? "storm" : "calm";
      const second = quoteSell(
        { ...m, ...quote, treasury: m.treasury + quote.fee },
        {
          ...player,
          [side]: 0n,
          balance: player.balance + quote.out,
          proceeds: player.proceeds + quote.out,
        },
        now,
        other,
        player[other],
      );
      if (second.ok) return quote.out + second.out;
    }
  }
  const proceeds = result || fixed ? undefined : liquidation();
  const pool = !result && !fixed && proceeds === undefined;
  const value = proceeds ?? positionValue(player, result?.stormPpm ?? (fixed ? PPM / 2n : m));
  return { value, profit: seasonProfit(player, value), sells, settled: !!result, pool, fixed };
}

export function plants(m: MarketView, players: PlayerView[], owner?: string) {
  const { result, voided } = plate(m);
  return players
    .filter((p) => p.seasonId === m.seasonId && hasPosition(p))
    .sort((a, b) =>
      a.owner === owner ? -1 : b.owner === owner ? 1 : a.owner.localeCompare(b.owner),
    )
    .flatMap((p) =>
      sides
        .filter((s) => p[s] > 0n)
        .map((side) => {
          const shares = p[side];
          const q = result?.stormPpm ?? (voided ? PPM / 2n : stormPricePpm(m));
          const value = (shares * (side === "storm" ? q : PPM - q)) / PPM;
          return {
            id: p.owner + side,
            owner: p.owner,
            side,
            shares,
            value,
            own: p.owner === owner,
            shape: specimen(p.owner),
            height: 0.36 + Math.min(0.64, Math.log1p(Number(value) / 1e6) / 10),
          };
        }),
    );
}
export type Plant = ReturnType<typeof plants>[number];

interface Point {
  second: number;
  move: number;
  checkpoint: boolean;
}
export interface Observation {
  market: MarketView;
  points: Point[];
  changes: bigint;
  exact: boolean;
  within: number;
}
function change(from: bigint, to: bigint) {
  return from > 0n ? Number(to - from) / Number(from) : 0;
}
// The account exposes the last price of each earlier second, never its individual ticks.
// Keep those observations separate from subsequently received high-frequency returns.
export function observe(previous: Observation | undefined, m: MarketView): Observation {
  const fresh =
    !previous ||
    previous.market.seasonId !== m.seasonId ||
    previous.market.seasonSamples > m.seasonSamples;
  if (fresh) {
    const points: Point[] = [];
    let changes = 0n;
    for (let i = 1; i < m.filled; i++) {
      const move = change(m.checkpoints[i - 1].price, m.checkpoints[i].price);
      if (move !== 0) changes++;
      points.push({ second: i, move, checkpoint: true });
    }
    return { market: m, points, changes, exact: m.seasonSamples === 0n, within: 0 };
  }
  const last = previous.market;
  // Before the first season, scroll the meter history without attributing
  // any warm-up samples to a season.
  if (m.seasonId === 0n && m.meter.samples > last.meter.samples && last.meter.prevPrice > 0n) {
    const shift = Number(m.meter.samples - last.meter.samples) / 10;
    const points = previous.points
      .filter((p) => p.second >= shift)
      .map((p) => ({ ...p, second: p.second - shift }));
    points.push({
      second: 119.9,
      move: change(last.meter.prevPrice, m.meter.prevPrice),
      checkpoint: false,
    });
    return { ...previous, market: m, points };
  }
  if (m.seasonSamples === last.seasonSamples) return { ...previous, market: m };
  const delta = m.seasonSamples - last.seasonSamples;
  const crossedEnd = m.meter.lastTickAt >= m.openedAt + SEASON_SECONDS;
  const meterInSeason = !crossedEnd && m.meter.samples - last.meter.samples === delta;
  const changes = previous.changes + (m.meter.priceChanges - last.meter.priceChanges);
  if (!meterInSeason || delta > 1n || m.meter.lastTickAt - last.meter.lastTickAt > 1n) {
    const partial = last.filled - 1;
    // In a live gap, replace the incomplete second with its checkpoint.
    // At the end keep all observed ticks, including the final partial second.
    const points = meterInSeason
      ? previous.points.filter((p) => p.second < partial)
      : previous.points.slice();
    let knownChanges = previous.changes;
    if (!meterInSeason && partial >= 0) {
      const move = change(last.meter.prevPrice, m.checkpoints[partial].price);
      if (move) {
        points.push({ second: partial + 0.99, move, checkpoint: true });
        knownChanges++;
      }
    }
    for (let i = Math.max(1, meterInSeason ? partial : last.filled); i < m.filled; i++) {
      const move = change(m.checkpoints[i - 1].price, m.checkpoints[i].price);
      if (move) knownChanges++;
      points.push({ second: i, move, checkpoint: true });
    }
    // The global meter may include post-season ticks. In that case only
    // count changes evidenced by the season's own checkpoints.
    return {
      market: m,
      points,
      changes: meterInSeason ? changes : knownChanges,
      exact: meterInSeason && previous.exact,
      within: 0,
    };
  }
  const within = m.meter.lastTickAt === last.meter.lastTickAt ? previous.within + 1 : 0;
  const second = Number(m.meter.lastTickAt - m.openedAt) + Math.min(0.98, within / 10);
  const point = {
    second,
    move: change(last.meter.prevPrice, m.meter.prevPrice),
    checkpoint: false,
  };
  return {
    market: m,
    changes,
    points: [...previous.points, point],
    within,
    exact: previous.exact,
  };
}
