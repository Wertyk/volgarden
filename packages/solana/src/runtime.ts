import type { Clock, Log, Random } from "@volgarden/application";

export const systemClock: Clock = {
  nowMs: Date.now,
  elapsedMs: () => performance.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};
export const systemRandom: Random = { next: Math.random };
export const consoleLog: Log = { warn: (message) => console.warn(message) };
