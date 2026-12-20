import { ChainTime, type MarketFeed, type Snapshot } from "@volgarden/application";
import type { MarketView, PlayerView } from "@volgarden/domain";
import { tradingEnded } from "./model";
import type { Label, Session } from "./session";

type Checkpoint = MarketView["checkpoints"][number];
interface Entry {
  ms: number;
  slot: bigint;
  market: Omit<MarketView, "checkpoints">;
  patches: [number, Checkpoint][];
  positions?: PlayerView[];
}
type RecordingLabel = Label & Pick<Session, "feedAddress">;
export interface Recording extends RecordingLabel {
  version: 1;
  entries: Entry[];
}
export function capture(label: RecordingLabel) {
  const data: Recording = {
    version: 1,
    program: label.program,
    market: label.market,
    feedAddress: label.feedAddress,
    bots: label.bots,
    botsReady: label.botsReady,
    entries: [],
  };
  let previous: readonly Checkpoint[] = [];
  return {
    data,
    append(
      { market: { checkpoints, ...market }, slot }: Snapshot,
      ms: number,
      positions?: PlayerView[],
    ) {
      const patches: Entry["patches"] = [];
      checkpoints.forEach((cp, i) => {
        if (cp.price !== previous[i]?.price || cp.sumSq !== previous[i]?.sumSq)
          patches.push([i, cp]);
      });
      const entry = { ms, slot, market, patches, positions };
      data.entries.push(entry);
      previous = checkpoints;
      return entry;
    },
  };
}
// The live endpoint emits one JSON data line per event. Fetch chunks can
// split a frame anywhere or contain several events from different generations.
export function botEvents(label: Label) {
  let pending = "";
  return (chunk: string) => {
    const events = (pending + chunk).split(/\r?\n\r?\n/);
    pending = events.pop() ?? "";
    for (const event of events) {
      if (/^event: botsReady\r?\ndata: (true|false)$/.test(event)) {
        label.botsReady = event.endsWith("true");
        continue;
      }
      const match = /^event: bots\r?\ndata: (.+)$/.exec(event);
      if (!match) continue;
      for (const { owner, name } of JSON.parse(match[1])) {
        if (owner && name && !label.bots.some((bot) => bot.owner === owner))
          label.bots.push({ owner, name });
      }
    }
  };
}

// Trades and repeated snapshots cannot fill a gap between actual samples.
// meter.samples keeps advancing through the draw after seasonSamples stops.
interface Coverage {
  last?: Entry;
  gap: number;
  missed: bigint;
}

const initial: Coverage = { gap: 0, missed: 0n };
function measure(coverage: Coverage, entry: Entry): Coverage {
  const last = coverage.last ?? entry;
  const advance = entry.market.meter.samples - last.market.meter.samples;
  // A reconnect may deliver widely separated on-chain samples in one batch.
  const seconds = Number(entry.market.lastAt - last.market.lastAt);
  return {
    last: advance > 0n ? entry : last,
    gap: Math.max(coverage.gap, entry.ms - last.ms, seconds > 2 ? seconds * 1000 : 0),
    missed: coverage.missed + (advance > 1n ? advance - 1n : 0n),
  };
}

export function recordSeason(label: RecordingLabel, existing?: Recording, warn = console.warn) {
  const best = existing?.entries.reduce(measure, initial);
  let coverage = initial;
  let log: ReturnType<typeof capture> | undefined;
  let start = 0;
  let drew = false;
  let season: bigint | undefined;
  return (snapshot: Snapshot, now: number, positions?: PlayerView[]) => {
    const { market, slot } = snapshot;
    const skip = (reason: string) =>
      warn(`Season ${market.seasonId}: ${reason}. Waiting for the next season.`);
    if (season !== market.seasonId) {
      season = market.seasonId;
      log = undefined;
      if (market.phase === "idle") return;
      if (
        market.phase !== "live" ||
        market.lastAt !== market.openedAt ||
        market.seasonSamples !== 0n
      ) {
        skip("missed opening with zero samples");
        return;
      }
      log = capture(label);
      coverage = initial;
      start = now;
      drew = false;
    }
    if (!log) return;
    const results = market.results.filter((r) => r.seasonId === market.seasonId);
    const entry = log.append({ market: { ...market, results }, slot }, now - start, positions);
    coverage = measure(coverage, entry);
    const { gap, missed } = coverage;
    if (gap > 2000) {
      skip(`sample gap of ${gap} ms exceeds 2 s`);
      log = undefined;
      return;
    }
    if (market.phase === "drawing") drew = true;
    if (market.phase !== "idle") return;
    const { data } = log;
    data.botsReady = label.botsReady;
    log = undefined;
    if (!drew || !results.length || results[0].void) skip("missing draw or valid settlement");
    else if (best && (missed > best.missed || gap > best.gap))
      skip(`existing recording is better (new gap ${gap} ms, ${missed} missed samples)`);
    else return data;
  };
}

export function encode(log: Recording) {
  return JSON.stringify(log, (_, v: unknown) =>
    typeof v === "bigint" ? { integer: v.toString() } : v,
  );
}
export function decode(raw: string): Recording {
  const log: Recording = JSON.parse(raw, (_, v) =>
    v && typeof v.integer === "string" ? BigInt(v.integer) : v,
  );
  if (
    log.version !== 1 ||
    !log.entries?.length ||
    log.entries[0].patches.length !== 120 ||
    !log.entries.every(
      (e) => typeof e.slot === "bigint" && typeof e.market.meter?.samples === "bigint" && e.ms >= 0,
    )
  )
    throw Error("Invalid recording");
  return log;
}
export function* frames(log: Recording) {
  const checkpoints: Checkpoint[] = [];
  let positions: PlayerView[] = [];
  let afterClose = false;
  for (const entry of log.entries) {
    for (const [i, cp] of entry.patches) checkpoints[i] = cp;
    if (!afterClose && tradingEnded(entry.market)) {
      positions = [];
      afterClose = true;
    }
    positions = entry.positions ?? positions;
    yield {
      ms: entry.ms,
      positions,
      snapshot: { market: { ...entry.market, checkpoints: checkpoints.slice() }, slot: entry.slot },
    };
  }
}
export function replay(log: Recording): Session {
  const all = Array.from(frames(log));
  // A real callback can arrive between two 250 ms text updates. Leave two
  // updates to show the draw, preserving its ticks and the actual bell.
  const draw = all.find((frame) => frame.snapshot.market.phase === "drawing");
  let index = 0;
  const feed: MarketFeed = {
    snapshot: async () => all[index].snapshot,
    subscribe(push, status) {
      let timer: ReturnType<typeof setTimeout>;
      status("online");
      const play = () => {
        const frame = all[index];
        push(frame.snapshot);
        const next = (index + 1) % all.length;
        let delay = next ? all[next].ms - frame.ms : 4800;
        if (
          draw &&
          next &&
          frame.snapshot.market.phase === "drawing" &&
          all[next].snapshot.market.phase === "idle"
        ) {
          delay = Math.max(delay, draw.ms + 500 - frame.ms);
        }
        timer = setTimeout(() => {
          index = next;
          play();
        }, delay);
      };
      play();
      return () => clearTimeout(timer);
    },
  };
  return {
    program: log.program,
    market: log.market,
    feedAddress: log.feedAddress,
    bots: log.bots,
    botsReady: log.botsReady,
    mode: "recorded",
    time: new ChainTime(),
    clock: {
      nowMs: () => all[index].ms,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    },
    feed,
    positions: async () => all[index].positions,
    device: async () => undefined,
    close() {},
  };
}
