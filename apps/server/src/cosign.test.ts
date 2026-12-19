import { blockhash, generateKeyPairSigner, getAddressEncoder } from "@solana/kit";
import { buildRejoin, createConfig, TOKEN_PROGRAM } from "@volgarden/solana";
import { expect, it, vi } from "vitest";
import { CoSigner, validDestination } from "./cosign";

it("refuses a stale, pending or already processed packet and never relays the same transaction twice", async () => {
  const owner = await generateKeyPairSigner();
  const sponsor = await generateKeyPairSigner();
  const config = await createConfig({ admin: owner.address });
  const wire = await buildRejoin(config, owner, sponsor.address, {
    blockhash: blockhash(config.market),
    lastValidBlockHeight: 99n,
  });
  const chain = {
    fresh: vi.fn(async () => false),
    seen: vi.fn(async () => false),
    validate: vi.fn(async () => true),
    send: vi.fn(async () => {}),
  };
  const relay = new CoSigner(config, sponsor, chain);
  await expect(relay.send("rejoin", wire)).rejects.toThrow("stale");
  chain.fresh.mockResolvedValue(true);
  const results = await Promise.allSettled([
    relay.send("rejoin", wire),
    relay.send("rejoin", wire),
  ]);
  expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  await expect(relay.send("rejoin", wire)).rejects.toThrow("duplicate");
  chain.seen.mockResolvedValue(true);
  await expect(new CoSigner(config, sponsor, chain).send("rejoin", wire)).rejects.toThrow(
    "duplicate",
  );
  expect(chain.send).toHaveBeenCalledTimes(1);
});

it("checks mint, initialized state and token authority for destination accounts", async () => {
  const c = await createConfig({ admin: (await generateKeyPairSigner()).address });
  const bytes = Buffer.alloc(165);
  bytes.set(getAddressEncoder().encode(c.mint));
  bytes.set(getAddressEncoder().encode(c.admin), 32);
  const account = () => ({
    owner: TOKEN_PROGRAM,
    data: [bytes.toString("base64"), "base64"] as const,
  });
  expect(validDestination(c, account())).toBe(false);
  bytes[108] = 1;
  expect(validDestination(c, account())).toBe(true);
  expect(validDestination(c, account(), c.admin)).toBe(true);
  expect(validDestination(c, account(), c.feed)).toBe(false);
  expect(validDestination(c, null)).toBe(false);
  expect(validDestination(c, null, c.feed)).toBe(true);
  bytes[0] ^= 1;
  expect(validDestination(c, account())).toBe(false);
});
