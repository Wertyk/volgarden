import {
  delegateBufferPdaFromDelegatedAccountAndOwnerProgram,
  delegationMetadataPdaFromDelegatedAccount,
  delegationRecordPdaFromDelegatedAccount,
  DELEGATION_PROGRAM_ID as kitDelegation,
} from "@magicblock-labs/ephemeral-rollups-kit";
import { blockhash, generateKeyPairSigner, getTransactionEncoder } from "@solana/kit";
import { expect, it } from "vitest";
import {
  crankAddress,
  DELEGATION_PROGRAM_ID,
  delegationAddresses,
  findMarketPda,
  findPlayerPda,
  getJoinInstructionAsync,
  getMarketDecoder,
  getPlayerDecoder,
  getTickedEventEncoder,
  parseTickedEvent,
  signInstruction,
  VALIDATOR,
  VOLGARDEN_PROGRAM_ADDRESS,
  WIF,
} from "./index";

it("signs a sponsored join with only the payer and matches the kit delegation PDAs", async () => {
  const payer = await generateKeyPairSigner();
  const owner = (await generateKeyPairSigner()).address;
  const [market] = await findMarketPda({ admin: payer.address, feed: WIF });
  const [player] = await findPlayerPda({ market, owner });
  const ix = await getJoinInstructionAsync({ payer, owner, market });
  expect(kitDelegation).toBe(DELEGATION_PROGRAM_ID);
  expect(await delegationAddresses(player)).toEqual(
    await Promise.all([
      delegateBufferPdaFromDelegatedAccountAndOwnerProgram(player, VOLGARDEN_PROGRAM_ADDRESS),
      delegationRecordPdaFromDelegatedAccount(player),
      delegationMetadataPdaFromDelegatedAccount(player),
    ]),
  );
  const addresses = ix.accounts.map((a) => a.address);
  for (const key of [...(await delegationAddresses(player)), player])
    expect(addresses).toContain(key);
  const tx = await signInstruction(payer, ix, {
    blockhash: blockhash("11111111111111111111111111111111"),
    lastValidBlockHeight: 1n,
  });
  expect(Object.keys(tx.signatures)).toEqual([payer.address]);
  expect(getTransactionEncoder().encode(tx).length).toBeLessThanOrEqual(1232);
});

it("decodes the nested zero-copy layout by field name", () => {
  const data = new Uint8Array(3816);
  const view = new DataView(data.buffer);
  view.setBigUint64(176, 123n, true);
  view.setUint32(176 + 88 + 16, 600, true);
  view.setBigInt64(176 + 112, -1n, true);
  view.setBigUint64(176 + 184 + 119 * 16 + 8, 42n, true);
  view.setBigUint64(3816 - 48 + 8, 12345n, true);
  const { state } = getMarketDecoder().decode(data);
  expect(state.treasury).toBe(123n);
  expect(state.config.rateWindow).toBe(600);
  expect(state.meter.prevPrice).toBe(-1n);
  expect(state.checkpoints[119].sumSq).toBe(42n);
  expect(state.results[31].escrow).toBe(12345n);
  const player = new Uint8Array(168);
  new DataView(player.buffer).setBigInt64(128, -10n, true);
  expect(getPlayerDecoder().decode(player).state.pnl).toBe(-10n);
});

it("derives distinct cranks and decodes market-scoped tick logs", async () => {
  const [market] = await findMarketPda({ admin: VALIDATOR, feed: WIF });
  expect(await crankAddress(market, 1n)).not.toBe(await crankAddress(market, 0n));
  const tick = {
    market,
    seasonId: 1n,
    at: 1000n,
    sample: 10n,
    second: 2,
    price: 123n,
    publishTime: 999n,
    sumSq: 42n,
  };
  const bytes = getTickedEventEncoder().encode(tick);
  expect(parseTickedEvent(bytes)).toEqual(tick);
  expect(() => parseTickedEvent(bytes.slice(8))).toThrow();
});
