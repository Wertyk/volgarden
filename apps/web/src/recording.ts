import type { MarketFeed, Snapshot } from "@volgarden/application";
import type { MarketView, PlayerView } from "@volgarden/domain";
import type { Label, Session } from "./session";

type Checkpoint = MarketView["checkpoints"][number];
interface Entry {
  ms: number;
  slot: bigint;
  market: Omit<MarketView, "checkpoints">;
  patches: [number, Checkpoint][];
  positions?: PlayerView[];
}
interface Recording extends Label {
  version: 1;
  entries: Entry[];
}
export function capture(label: Label) {
  const data: Recording = {
    version: 1,
    program: label.program,
    market: label.market,
    bots: label.bots,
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
      data.entries.push({ ms, slot, market, patches, positions });
      previous = checkpoints;
    },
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
  for (const entry of log.entries) {
    for (const [i, cp] of entry.patches) checkpoints[i] = cp;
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
        timer = setTimeout(
          () => {
            index = next;
            play();
          },
          next ? all[next].ms - frame.ms : 4800,
        );
      };
      play();
      return () => clearTimeout(timer);
    },
  };
  return {
    program: log.program,
    market: log.market,
    bots: log.bots,
    mode: "recorded",
    feed,
    positions: async () => all[index].positions,
    device: async () => undefined,
    close() {},
  };
}
