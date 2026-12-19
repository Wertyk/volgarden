import type { Clock, Log, Random } from "@volgarden/application";

export const systemClock: Clock = {
  nowMs: () => Date.now(),
  elapsedMs: () => performance.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

// Give the whole poll one budget, including any follow-up RPCs. Some transports
// still resolve after abort, so reject the poll independently of cancellation.
export async function readRpc<T>(read: (signal: AbortSignal) => Promise<T>, remainingMs = 3000) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => {
        const error = Error("RPC read timed out");
        reject(error);
        controller.abort(error);
      },
      Math.min(3000, remainingMs),
    );
  });
  try {
    return await Promise.race([read(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
export const systemRandom: Random = { next: Math.random };
export const consoleLog: Log = { warn: (message) => console.warn(message) };
