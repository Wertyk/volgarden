import type { Probe } from "@volgarden/solana";

export type Sample = Pick<
  Probe,
  "ticks" | "staleTicks" | "priceChanges" | "lastTickSlot" | "lastTickTime" | "maxSlotGap"
> & { receivedMs: number };

export function median(values: number[]) {
  if (values.length === 0) throw new Error("No measurements");
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function summarize(samples: Sample[]) {
  const first = samples[0];
  let last = first;
  let ticksSeen = 0;
  const gaps: number[] = [];
  for (const next of samples) {
    if (next.ticks <= last.ticks) continue;
    // VRF writes can repeat the counter. A dropped notification spans several gaps.
    if (next.ticks === last.ticks + 1n) gaps.push(Number(next.lastTickSlot - last.lastTickSlot));
    last = next;
    ticksSeen++;
  }
  const ticksElapsed = Number(last.ticks - first.ticks);
  const durationMs = last.receivedMs - first.receivedMs;
  if (durationMs <= 0) throw new Error("No observation interval");
  return {
    ticksSeen,
    ticksElapsed,
    durationMs,
    gapSamples: gaps.length,
    medianSlotGap: median(gaps),
    worstSlotGap: Math.max(...gaps),
    lifetimeWorstSlotGap: Number(last.maxSlotGap),
    ticksPerSecond: (ticksElapsed * 1000) / durationMs,
    staleTicks: Number(last.staleTicks - first.staleTicks),
    priceChanges: Number(last.priceChanges - first.priceChanges),
    driftMs: Number(last.lastTickTime) * 1000 - last.receivedMs,
    firstSlot: Number(first.lastTickSlot),
    lastSlot: Number(last.lastTickSlot),
  };
}
