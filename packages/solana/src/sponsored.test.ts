import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  blockhash,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createNoopSigner,
  createSolanaRpcFromTransport,
  createTransactionMessage,
  generateKeyPairSigner,
  getBase58Decoder,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type Instruction,
  partiallySignTransaction,
  pipe,
  type RpcTransport,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import type { Pending } from "@volgarden/application";
import { expect, it } from "vitest";
import { SolanaGameActions } from "./actions";
import { createConfig, SYSTEM_PROGRAM, tokenAccount } from "./config";
import { getRejoinInstructionAsync, getWithdrawInstructionAsync } from "./generated";
import { buildRejoin, buildWithdraw, checkSponsored, createAta } from "./sponsored";

const owner = await generateKeyPairSigner();
const sponsor = (await generateKeyPairSigner()).address;
const recipient = (await generateKeyPairSigner()).address;
const c = await createConfig({ admin: recipient });
const lifetime = { blockhash: blockhash(c.market), lastValidBlockHeight: 34n };
const dest = await tokenAccount(recipient, c.mint);
const ata = createAta(sponsor, dest, recipient, c.mint);
const pay = await getWithdrawInstructionAsync({
  owner,
  market: c.market,
  amount: 1n,
  destination: dest,
});
const transfer: Instruction = {
  programAddress: SYSTEM_PROGRAM,
  accounts: [
    { address: sponsor, role: AccountRole.WRITABLE_SIGNER },
    { address: recipient, role: AccountRole.WRITABLE },
  ],
  data: Uint8Array.of(2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0),
};
const budget = (units: number): Instruction => ({
  programAddress: address("ComputeBudget111111111111111111111111111111"),
  data: Uint8Array.of(2, units, units >> 8, units >> 16, units >> 24),
});
async function wire(ix: Instruction[], signed = true) {
  const tx = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(sponsor, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
    (m) => appendTransactionMessageInstructions(ix, m),
    compileTransaction,
  );
  return getBase64EncodedWireTransaction(
    signed ? await partiallySignTransaction([owner.keyPair], tx) : tx,
  );
}
const changed = (i: number, target = recipient): Instruction => ({
  ...pay,
  accounts: pay.accounts.map((a, j) => (j === i ? { ...a, address: target } : a)),
});
it.each([
  ["extra system transfer", [transfer, ata, pay]],
  ["different destination", [ata, changed(6)]],
  ["sponsor destination", [changed(6, sponsor)]],
  ["wrong player", [ata, changed(2)]],
  ["second withdrawal", [ata, pay, pay]],
  ["other program", [{ programAddress: c.feed }, ata, pay]],
  ["second creation", [ata, ata, pay]],
  ["wrong ATA payer", [createAta(owner.address, dest, recipient, c.mint), pay]],
  [
    "priority price",
    [{ ...budget(1), data: Uint8Array.of(3, 255, 255, 0, 0, 0, 0, 0, 0) }, ata, pay],
  ],
  ["vault destination", [changed(6, c.vault)]],
  [
    "sponsor as token owner",
    [
      createAta(sponsor, await tokenAccount(sponsor, c.mint), sponsor, c.mint),
      changed(6, await tokenAccount(sponsor, c.mint)),
    ],
  ],
  ["wrong market", [ata, changed(1)]],
  [
    "writable market",
    [
      ata,
      {
        ...pay,
        accounts: pay.accounts.map((a, i) => (i === 1 ? { ...a, role: AccountRole.WRITABLE } : a)),
      },
    ],
  ],
  ["compute limit", [budget(1400000), ata, pay]],
  ["repeated budget", [budget(100000), budget(100000), ata, pay]],
] as [string, Instruction[]][])("refuses a signed %s", async (_, instructions) => {
  expect(await checkSponsored(c, "withdraw", await wire(instructions), sponsor)).toMatchObject({
    ok: false,
  });
});
it("refuses missing, invalid and extra signatures, oversized and noncanonical packets", async () => {
  const good = await wire([ata, pay]);
  const corrupt = Buffer.from(good, "base64");
  corrupt[66] ^= 1;
  const extra = Buffer.from(good, "base64");
  extra[1] = 1;
  for (const bad of [
    await wire([pay], false),
    corrupt.toString("base64"),
    extra.toString("base64"),
    `${good}AAAA`,
    "A".repeat(1700),
    "!!",
  ]) {
    expect((await checkSponsored(c, "withdraw", bad, sponsor)).ok).toBe(false);
  }
  expect((await checkSponsored(c, "rejoin", good, sponsor)).ok).toBe(false);
});
it("builds only owner-signed messages and verifies canonical v0 instructions", async () => {
  const w = await buildWithdraw(c, owner, sponsor, recipient, 1n, lifetime);
  expect(w).toBe(await wire([ata, pay]));
  const tx = getTransactionDecoder().decode(Buffer.from(w, "base64"));
  expect(tx.signatures[sponsor]).toBeNull();
  expect(getCompiledTransactionMessageDecoder().decode(tx.messageBytes).version).toBe(0);
  for (const packet of [w, await wire([budget(300000), ata, pay]), await wire([pay])]) {
    expect(await checkSponsored(c, "withdraw", packet, sponsor)).toMatchObject({
      ok: true,
      owner: owner.address,
      destination: dest,
      amount: 1n,
    });
  }
  expect(
    await checkSponsored(c, "rejoin", await buildRejoin(c, owner, sponsor, lifetime), sponsor),
  ).toMatchObject({ ok: true, owner: owner.address });
});

it("journals the owner signature before the HTTP callback and recovers a lost reply from L1", async () => {
  const pending: Pending[] = [];
  const rpc = createSolanaRpcFromTransport((async ({ payload }) => {
    const { id, method } = payload as { id: number; method: string };
    const value = method === "getLatestBlockhash" ? lifetime : null;
    const result =
      method === "getSignaturesForAddress"
        ? [{ signature: getBase58Decoder().decode(new Uint8Array(64)) }]
        : method === "getTransaction"
          ? {
              transaction: { signatures: ["payer", pending[0].signature.split(":")[2]] },
              meta: { err: null },
            }
          : { context: { slot: 1 }, value };
    return { jsonrpc: "2.0", id, result };
  }) as RpcTransport);
  const kinds: string[] = [];
  const actions = new SolanaGameActions(
    c,
    { base: rpc, rollup: rpc },
    {
      owners: [owner],
      sponsored: {
        sponsor,
        send: async (kind, packet) => {
          kinds.push(kind);
          expect((await checkSponsored(c, kind, packet, sponsor)).ok).toBe(true);
          if (kind === "withdraw") {
            expect(pending).toHaveLength(1);
            throw Error("Lost response");
          }
          return "confirmed";
        },
      },
    },
  );
  await actions.rejoin(owner.address);
  await expect(
    actions.withdraw(owner.address, recipient, 1n, async (tx) => {
      pending.push(tx);
    }),
  ).rejects.toThrow("Lost response");
  expect(kinds).toEqual(["rejoin", "withdraw"]);
  expect(await actions.status("base", pending[0])).toBe("confirmed");
});

it("rejects a valid owner signature over a lookup table or changed delegation account", async () => {
  const compact = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(sponsor, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
    (m) => appendTransactionMessageInstructions([pay], m),
    (m) =>
      compressTransactionMessageUsingAddressLookupTables(m, { [c.feed]: [c.mint, c.market, dest] }),
    compileTransaction,
  );
  const packet = getBase64EncodedWireTransaction(
    await partiallySignTransaction([owner.keyPair], compact),
  );
  expect(await checkSponsored(c, "withdraw", packet, sponsor)).toMatchObject({
    ok: false,
    error: "shape",
  });
  const rejoin = await getRejoinInstructionAsync({
    owner,
    payer: createNoopSigner(sponsor),
    market: c.market,
    delegationRecordPlayer: c.feed,
  });
  expect(await checkSponsored(c, "rejoin", await wire([rejoin]), sponsor)).toMatchObject({
    ok: false,
    error: "shape",
  });
});

it("accepts either a recent blockhash or a full RPC lifetime from a client", async () => {
  expect(await buildRejoin(c, owner, sponsor, lifetime.blockhash)).toBe(
    await buildRejoin(c, owner, sponsor, lifetime),
  );
  expect(await buildWithdraw(c, owner, sponsor, recipient, 1n, lifetime.blockhash)).toBe(
    await buildWithdraw(c, owner, sponsor, recipient, 1n, lifetime),
  );
});
