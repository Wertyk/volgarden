import {
  type Address,
  containsBytes,
  getBase64Encoder,
  type ReadonlyUint8Array,
} from "@solana/kit";
import * as errors from "./generated/errors";
import * as events from "./generated/events";
import { VOLGARDEN_PROGRAM_ADDRESS } from "./generated/programs";

function decode(bytes: ReadonlyUint8Array) {
  if (containsBytes(bytes, events.TRADED_EVENT_DISCRIMINATOR, 0))
    return { kind: "Traded", data: events.parseTradedEvent(bytes) } as const;
  if (containsBytes(bytes, events.TICKED_EVENT_DISCRIMINATOR, 0))
    return { kind: "Ticked", data: events.parseTickedEvent(bytes) } as const;
  if (containsBytes(bytes, events.SEASON_OPENED_EVENT_DISCRIMINATOR, 0))
    return { kind: "SeasonOpened", data: events.parseSeasonOpenedEvent(bytes) } as const;
  if (containsBytes(bytes, events.BELL_REQUESTED_EVENT_DISCRIMINATOR, 0))
    return { kind: "BellRequested", data: events.parseBellRequestedEvent(bytes) } as const;
  if (containsBytes(bytes, events.SEASON_SETTLED_EVENT_DISCRIMINATOR, 0))
    return { kind: "SeasonSettled", data: events.parseSeasonSettledEvent(bytes) } as const;
  if (containsBytes(bytes, events.HARVESTED_EVENT_DISCRIMINATOR, 0))
    return { kind: "Harvested", data: events.parseHarvestedEvent(bytes) } as const;
}
export type GardenEvent = NonNullable<ReturnType<typeof decode>>;
export function decodeEvents(
  logs: readonly string[],
  program: Address = VOLGARDEN_PROGRAM_ADDRESS,
) {
  const events: GardenEvent[] = [];
  const stack: string[] = [];
  const encoder = getBase64Encoder();
  for (const line of logs) {
    const invoke = /^Program (\w+) invoke \[(\d+)\]$/.exec(line);
    if (invoke) {
      stack.length = Number(invoke[2]) - 1;
      stack.push(invoke[1]);
    } else if (/^Program \w+ (success|failed:)/.test(line)) stack.pop();
    else if (stack.at(-1) === program && line.startsWith("Program data: ")) {
      try {
        const event = decode(encoder.encode(line.slice(14)));
        if (event) events.push(event);
      } catch {
        /* Truncated data cannot establish a fill. */
      }
    }
  }
  return events;
}

// Derive names from the generated numeric constants, including admin errors.
const names = new Map<number, string>();
for (const [key, value] of Object.entries(errors)) {
  if (key.startsWith("VOLGARDEN_ERROR__") && typeof value === "number")
    names.set(
      value,
      key
        .slice("VOLGARDEN_ERROR__".length)
        .split("_")
        .map((word) => word[0] + word.slice(1).toLowerCase())
        .join(""),
    );
}
export function programError(error: unknown, depth = 0): string | undefined {
  if (depth > 6) return;
  if (typeof error === "string") {
    const match = /(?:Error Number: |custom program error: )(0x[\da-f]+|\d+)/i.exec(error);
    return match ? names.get(Number(match[1])) : undefined;
  }
  if (!error || typeof error !== "object") return;
  if (Array.isArray(error)) {
    for (const item of error) {
      const name = programError(item, depth + 1);
      if (name) return name;
    }
    return;
  }
  for (const field of ["Custom", "code"]) {
    const code = Reflect.get(error, field);
    if (typeof code === "bigint" || typeof code === "number") {
      const name = names.get(Number(code));
      if (name) return name;
    }
  }
  for (const field of ["InstructionError", "context", "err", "data", "logs", "cause", "message"]) {
    const name = programError(Reflect.get(error, field), depth + 1);
    if (name) return name;
  }
}
