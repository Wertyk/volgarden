import { blockhash, generateKeyPairSigner, signature } from "@solana/kit";
import {
  delegationAddresses,
  explorerLink,
  findGuestPda,
  getOpenGuestInstructionAsync,
  isDirectRefusal,
  signInstruction,
  VALIDATOR,
} from "@volgarden/solana";
import { describe, expect, it, vi } from "vitest";
import { guestSigner } from "./keys";
import { type Sample, summarize } from "./metrics";
import { Network, type Receipt } from "./network";

const sample = (ticks: number, slot: number, time: number): Sample => ({
  ticks: BigInt(ticks),
  lastTickSlot: BigInt(slot),
  lastTickTime: BigInt(time),
  staleTicks: BigInt(ticks - 100),
  priceChanges: BigInt(ticks * 2 - 200),
  maxSlotGap: 14n,
  receivedMs: time * 1000 + 120,
});

describe("evidence", () => {
  it("counts unique ticks, removes the baseline and excludes missed intervals from the median", () => {
    const stats = summarize([
      sample(100, 1, 50),
      sample(101, 11, 51),
      sample(101, 11, 51),
      sample(104, 41, 52),
      sample(105, 53, 53),
    ]);
    expect(stats).toMatchObject({
      ticksSeen: 3,
      ticksElapsed: 5,
      gapSamples: 2,
      medianSlotGap: 11,
      worstSlotGap: 12,
      lifetimeWorstSlotGap: 14,
      staleTicks: 5,
      priceChanges: 10,
      driftMs: -120,
      ticksPerSecond: 5 / 3,
    });
  });
  it("requires a real adjacent pair", () => {
    expect(() => summarize([sample(100, 1, 50), sample(102, 21, 51)])).toThrow();
  });
  it("accepts only the crank authorization failure", () => {
    expect(isDirectRefusal({ InstructionError: [0, "IncorrectAuthority"] })).toBe(true);
    for (const error of [
      null,
      { InstructionError: [0, "InvalidArgument"] },
      { InstructionError: [1, "IncorrectAuthority"] },
      new Error("timeout"),
    ]) {
      expect(isDirectRefusal(error)).toBe(false);
    }
  });
  it("encodes the EU explorer link", () => {
    expect(explorerLink("abc", "https://devnet-eu.magicblock.app")).toBe(
      "https://explorer.solana.com/tx/abc?cluster=custom&customUrl=https%3A%2F%2Fdevnet-eu.magicblock.app",
    );
  });
});

describe("throwaway signers", () => {
  it("recovers only the same guest across a restart", async () => {
    const secret = crypto.getRandomValues(new Uint8Array(32));
    const a = await guestSigner(secret, "run-1");
    expect((await guestSigner(secret, "run-1")).address).toBe(a.address);
    expect((await guestSigner(secret, "run-2")).address).not.toBe(a.address);
  });
  it("signs a sponsored open with the payer alone and validates Codama's PDAs against MagicBlock kit", async () => {
    const payer = await generateKeyPairSigner();
    const owner = (await generateKeyPairSigner()).address;
    const [guest] = await findGuestPda({ owner });
    const ix = await getOpenGuestInstructionAsync({ payer, owner, validator: VALIDATOR });
    const keys = await delegationAddresses(guest);
    expect(ix.accounts.slice(1, 5).map((a) => a.address)).toEqual([...keys, guest]);
    const tx = await signInstruction(payer, ix, {
      blockhash: blockhash("11111111111111111111111111111111"),
      lastValidBlockHeight: 1n,
    });
    expect(Object.keys(tx.signatures)).toEqual([payer.address]);
  });
});

it("recovers a confirmed ER write without repeating it or counting downtime as latency", async () => {
  const payer = await generateKeyPairSigner();
  const receipts: Record<string, Receipt> = {
    poke5: {
      layer: "er",
      signature: signature("1".repeat(64)),
      startedMs: 10,
      explorer: "mock",
      lastValidBlockHeight: 15,
    },
  };
  const save = vi.fn();
  const er = new Network("er", "http://127.0.0.1:1", receipts, save);
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, options) => {
    const call = JSON.parse(String(options?.body));
    expect(call.method).toBe("getSignatureStatuses");
    return Response.json({
      jsonrpc: "2.0",
      id: call.id,
      result: {
        context: { slot: 13 },
        value: [{ err: null, slot: 12, confirmationStatus: "confirmed", confirmations: 1 }],
      },
    });
  });
  try {
    await er.confirm("poke5", true);
    await er.send("poke5", payer, { programAddress: VALIDATOR });
    expect(receipts.poke5.outcome).toBe("confirmed");
    expect(receipts.poke5.latencyMs).toBeUndefined();
    expect(save).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
  } finally {
    fetchMock.mockRestore();
  }
});
