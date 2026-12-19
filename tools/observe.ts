import { type Address, createSolanaRpcSubscriptions } from "@solana/kit";
import {
  getProbeDecoder,
  PROBE_DISCRIMINATOR,
  VOLGARDEN_PROGRAM_ADDRESS as program,
} from "@volgarden/solana";
import { type Sample, summarize } from "./metrics";

const decoder = getProbeDecoder();

export function decodeProbe(account: { owner: Address; data: readonly [string, string] }) {
  const data = Buffer.from(account.data[0], "base64");
  if (
    account.owner !== program ||
    !data.subarray(0, 8).equals(Uint8Array.from(PROBE_DISCRIMINATOR))
  )
    throw new Error("Invalid Probe account");
  return decoder.decode(data);
}

export async function observe(ws: string, probe: Address) {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error("Tick observation timed out")),
    300_000,
  );
  try {
    const updates = await createSolanaRpcSubscriptions(ws)
      .accountNotifications(probe, { encoding: "base64", commitment: "confirmed" })
      .subscribe({ abortSignal: controller.signal });
    const samples: Sample[] = [];
    for await (const { value } of updates) {
      const current = decodeProbe(value);
      if (current.ticks <= (samples.at(-1)?.ticks ?? 0n)) continue;
      samples.push({ ...current, receivedMs: Date.now() });
      if (samples.length % 100 === 1) console.log("Tick observations", samples.length - 1);
      if (samples.length === 1001) return summarize(samples);
    }
    throw new Error("Subscription ended before 1,000 ticks");
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
