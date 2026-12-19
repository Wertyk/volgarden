import {
  blockhash,
  createSolanaRpcFromTransport,
  generateKeyPairSigner,
  getAddressEncoder,
  type RpcTransport,
} from "@solana/kit";
import {
  buildRejoin,
  buildWithdraw,
  checkSponsored,
  createConfig,
  TOKEN_PROGRAM,
} from "@volgarden/solana";
import { expect, it, vi } from "vitest";
import { player } from "../../../packages/domain/test/fixtures";
import { CoSigner, relayChain, validDestination } from "./cosign";

it("refuses a stale, pending or already processed packet and never relays the same transaction twice", async () => {
  const owner = await generateKeyPairSigner();
  const sponsor = await generateKeyPairSigner();
  const config = await createConfig({ admin: owner.address });
  const wire = await buildRejoin(config, owner, sponsor.address, {
    blockhash: blockhash(config.market),
    lastValidBlockHeight: 99n,
  });
  const chain = {
    fresh: vi.fn(async (): Promise<false | bigint> => false),
    seen: vi.fn(async () => false),
    validate: vi.fn(async () => true),
    send: vi.fn(async () => {}),
  };
  const relay = new CoSigner(config, sponsor, chain);
  await expect(relay.send("rejoin", wire)).rejects.toThrow("stale");
  chain.fresh.mockResolvedValue(100n);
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
  expect(validDestination(c, null, c.admin)).toBe(true);
  expect(validDestination(c, null, c.vault)).toBe(false);
  bytes[0] ^= 1;
  expect(validDestination(c, account())).toBe(false);
});

it("checks the wallet behind an ATA creation as well as the derived token account", async () => {
  const owner = await generateKeyPairSigner();
  const sponsor = (await generateKeyPairSigner()).address;
  const wallet = (await generateKeyPairSigner()).address;
  const c = await createConfig({ admin: owner.address });
  const packet = await buildWithdraw(c, owner, sponsor, wallet, 1n, blockhash(c.market));
  const tx = await checkSponsored(c, "withdraw", packet, sponsor);
  if (!tx.ok) throw Error(tx.error);
  const data = Buffer.alloc(165);
  data[108] = 1;
  const rpc = createSolanaRpcFromTransport((async ({ payload }) => {
    const { id, params } = payload as { id: number; params: string[] };
    const value =
      params[0] === wallet
        ? { owner: TOKEN_PROGRAM, data: [data.toString("base64"), "base64"] }
        : null;
    return { id, jsonrpc: "2.0", result: { context: { slot: 1 }, value } };
  }) as RpcTransport);
  const relay = relayChain(c, rpc, {
    locate: async () => ({ where: "base", player }),
    tradeState: vi.fn(),
    leaderboard: vi.fn(),
    openPositions: vi.fn(),
  });
  await expect(relay.validate(tx)).rejects.toThrow("destination");
});
