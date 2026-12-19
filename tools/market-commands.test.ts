import {
  blockhash,
  createSolanaRpcFromTransport,
  generateKeyPairSigner,
  getAddressEncoder,
  getBase64Decoder,
  getTransactionEncoder,
  type Instruction,
  type RpcTransport,
  signature,
} from "@solana/kit";
import {
  crankAddress,
  createConfig,
  DELEGATION_PROGRAM_ID,
  identifyVolgardenInstruction,
  MARKET_DISCRIMINATOR,
  SolanaGameActions,
  signInstructions,
  VALIDATOR,
  VolgardenInstruction,
} from "@volgarden/solana";
import { expect, it, vi } from "vitest";
import { market, player, result } from "../packages/domain/test/fixtures";
import { auditBalances, runCommand, settings } from "./market-commands";

it("reconciles escrow, collateral and balances without losing integer precision", () => {
  const balances = {
    rollup: [{ ...player, balance: 2n ** 60n }],
    base: [{ ...player, owner: "second", balance: 1n }],
  };
  const m = { ...market, results: [result, { ...result, seasonId: 2n }] };
  const vault = 2n ** 60n + 1n + market.treasury + market.collateral + 2n * result.escrow;
  expect(auditBalances(m, balances, vault)).toMatchObject({
    difference: 0n,
    escrows: 2n * result.escrow,
  });
  expect(auditBalances(m, balances, vault - 1n).difference).toBe(-1n);
});
it("preserves unspecified settings and refuses out-of-range values", () => {
  expect(settings({ FEE_PPM: "0" }, { ...market.config, rateWindow: 50 })).toMatchObject({
    rateWindow: 50,
    feePpm: 0n,
  });
  expect(() => settings({ RATE_WINDOW: "0" })).toThrow();
  expect(() => settings({ FEE_PPM: "1000000" })).toThrow();
});
it("checks existing ownership, crank, config and commit ordinal before sending", async () => {
  const admin = await generateKeyPairSigner();
  const c = await createConfig({ admin: admin.address });
  const data = new Uint8Array(3816);
  const view = new DataView(data.buffer);
  data.set(MARKET_DISCRIMINATOR);
  data.set(getAddressEncoder().encode(c.admin), 8);
  data.set(getAddressEncoder().encode(c.feed), 40);
  data.set(getAddressEncoder().encode(c.mint), 136);
  data[171] = 1;
  data[172] = 1;
  view.setBigUint64(104, 1000n, true);
  view.setBigUint64(264, 1000000n, true);
  view.setBigUint64(272, 5000000000n, true);
  view.setUint32(280, 600, true);
  view.setUint32(284, 10000, true);
  const client = (owner: string) =>
    createSolanaRpcFromTransport((async () => ({
      jsonrpc: "2.0",
      id: "1",
      result: {
        context: { slot: 1099 },
        value: { owner, data: [getBase64Decoder().decode(data), "base64"] },
      },
    })) as RpcTransport);
  const clients = { rollup: client(c.program), base: client(DELEGATION_PROGRAM_ID) };
  const actions = new SolanaGameActions(c, clients, { admin });
  const l1 = vi
    .spyOn(actions.senders.base, "send")
    .mockRejectedValue(Error("unexpected base write"));
  const er = vi
    .spyOn(actions.senders.rollup, "send")
    .mockRejectedValue(Error("unexpected rollup write"));
  const ctx = { c, clients, actions, admin, env: {} };
  for (const command of ["init", "delegate", "cancel", "set-config", "commit"] as const)
    await runCommand(command, ctx);
  data.set(getAddressEncoder().encode(VALIDATOR), 72);
  await runCommand("schedule", ctx);
  expect(await runCommand("status", ctx)).toMatchObject({
    crankHealth: "healthy",
    slotsSinceTick: 99n,
  });
  await runCommand("repair", ctx);
  expect(l1).not.toHaveBeenCalled();
  expect(er).not.toHaveBeenCalled();
  await expect(runCommand("commit", { ...ctx, env: { COMMIT_NUMBER: "2" } })).rejects.toThrow(
    "unexpected rollup write",
  );
  expect(er).toHaveBeenCalledOnce();
});

it("builds base setup and atomic crank recovery against the current sequence", async () => {
  const admin = await generateKeyPairSigner();
  const c = await createConfig({ admin: admin.address });
  const data = new Uint8Array(3816);
  const view = new DataView(data.buffer);
  data.set(MARKET_DISCRIMINATOR);
  data.set(getAddressEncoder().encode(c.admin), 8);
  data.set(getAddressEncoder().encode(c.feed), 40);
  data.set(getAddressEncoder().encode(c.mint), 136);
  view.setBigUint64(104, 1000n, true);
  view.setBigUint64(112, 3n, true);
  view.setBigUint64(176, 1000000000n, true);
  let exists = false;
  let delegated = false;
  const rpc = (base: boolean) =>
    createSolanaRpcFromTransport((async ({ payload }: { payload: unknown }) => {
      const { id, method } = payload as { id: string; method: string };
      const context = { slot: 1100 };
      const value = exists
        ? {
            owner: base && delegated ? DELEGATION_PROGRAM_ID : c.program,
            data: [getBase64Decoder().decode(data), "base64"],
          }
        : null;
      if (method === "getAccountInfo") return { id, jsonrpc: "2.0", result: { context, value } };
      if (method === "getProgramAccounts") return { id, jsonrpc: "2.0", result: [] };
      if (method === "getTokenAccountBalance" && base)
        return {
          id,
          jsonrpc: "2.0",
          result: { context, value: { amount: "1000000000", decimals: 6 } },
        };
      throw Error(method);
    }) as RpcTransport);
  const clients = { base: rpc(true), rollup: rpc(false) };
  const actions = new SolanaGameActions(c, clients, { admin });
  const l1 = vi.spyOn(actions.senders.base, "send").mockResolvedValue(signature("1".repeat(64)));
  const er = vi.spyOn(actions.senders.rollup, "send").mockResolvedValue(signature("1".repeat(64)));
  const ctx = { c, clients, actions, admin, env: {} };
  const kinds = (ixs: readonly Instruction[]) =>
    ixs.map((ix) => identifyVolgardenInstruction(ix.data ?? new Uint8Array()));
  await runCommand("init", ctx);
  exists = true;
  await runCommand("delegate", ctx);
  expect(l1.mock.calls.map(([, ixs]) => kinds(ixs))).toEqual([
    [VolgardenInstruction.Initialize],
    [VolgardenInstruction.DelegateMarket],
  ]);
  expect(l1.mock.calls[0][1][0].accounts?.map((a) => a.address)).toContain(c.vault);
  delegated = true;
  data[171] = 1;
  await runCommand("schedule", ctx);
  data.set(getAddressEncoder().encode(await crankAddress(c.market, 3n)), 72);
  expect(await runCommand("status", ctx)).toMatchObject({
    crankHealth: "silent",
    slotsSinceTick: 100n,
  });
  await runCommand("repair", ctx);
  expect(kinds(er.mock.calls[0][1])).toEqual([VolgardenInstruction.ScheduleTick]);
  const repair = er.mock.calls[1][1];
  expect(kinds(repair)).toEqual([
    VolgardenInstruction.TickFallback,
    VolgardenInstruction.CancelTick,
    VolgardenInstruction.ScheduleTick,
  ]);
  expect(repair[2].accounts?.map((a) => a.address)).toContain(await crankAddress(c.market, 4n));
  const tx = await signInstructions(admin, repair, {
    blockhash: blockhash("1".repeat(32)),
    lastValidBlockHeight: 1n,
  });
  expect(getTransactionEncoder().encode(tx).length).toBeLessThanOrEqual(1232);
  expect(await runCommand("audit", ctx)).toMatchObject({ difference: 0n, vault: 1000000000n });
});

it("documents the CLI defaults, commit race and shared bot budget", async () => {
  const { readFile } = await import("node:fs/promises");
  const operations = await readFile(new URL("../docs/OPERATIONS.md", import.meta.url), "utf8");
  expect(operations).toContain("keeper.json");
  expect(operations).toContain("SOL/USD");
  expect(operations).toContain("60% of the opening seed");
  expect(operations).toMatch(/concurrent.*commits/i);
});
