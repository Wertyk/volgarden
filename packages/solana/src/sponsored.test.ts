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
  getAddressEncoder,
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
import { CashOut, type Pending } from "@volgarden/application";
import { expect, it, vi } from "vitest";
import { player } from "../../domain/test/fixtures";
import { SolanaGameActions } from "./actions";
import { createConfig, SYSTEM_PROGRAM, TOKEN_PROGRAM, tokenAccount } from "./config";
import { getRejoinInstructionAsync, getWithdrawInstructionAsync } from "./generated";
import { cashJournal } from "./journal";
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
    if (method === "getTransaction")
      expect((payload as { params: unknown[] }).params[1]).toMatchObject({
        maxSupportedTransactionVersion: 1,
      });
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

it("refuses missing off-curve accounts and wrong mints before signing", async () => {
  let value: unknown = null;
  const rpc = createSolanaRpcFromTransport((async ({ payload }) => ({
    id: (payload as { id: number }).id,
    jsonrpc: "2.0",
    result: { context: { slot: 1 }, value },
  })) as RpcTransport);
  const actions = new SolanaGameActions(c, { base: rpc, rollup: rpc }, { owners: [owner] });
  await expect(actions.validateDestination(dest)).rejects.toThrow(
    "This is a token account that does not exist yet. Enter a wallet address.",
  );
  const data = Buffer.alloc(165);
  data[108] = 1;
  value = { owner: TOKEN_PROGRAM, data: [data.toString("base64"), "base64"] };
  await expect(actions.validateDestination(dest)).rejects.toMatchObject({ code: "destination" });
  data.set(getAddressEncoder().encode(c.mint));
  value = { owner: TOKEN_PROGRAM, data: [data.toString("base64"), "base64"] };
  await actions.validateDestination(dest);
});
it("takes a different blockhash before signing a second identical withdrawal", async () => {
  let reads = 0;
  const rpc = createSolanaRpcFromTransport((async ({ payload }) => {
    const { id, method } = payload as { id: number; method: string };
    const value =
      method === "getLatestBlockhash"
        ? { ...lifetime, blockhash: ++reads <= 2 ? lifetime.blockhash : c.feed }
        : null;
    return { jsonrpc: "2.0", id, result: { context: { slot: 1 }, value } };
  }) as RpcTransport);
  const packets: string[] = [];
  const signTransactions = vi.fn(owner.signTransactions);
  const actions = new SolanaGameActions(
    c,
    { base: rpc, rollup: rpc },
    {
      owners: [{ ...owner, signTransactions }],
      sponsored: {
        sponsor,
        send: async (_, packet) => {
          packets.push(packet);
          return "confirmed";
        },
      },
    },
  );
  for (let i = 0; i < 2; i++) await actions.withdraw(owner.address, recipient, 1n, async () => {});
  expect(packets[0]).not.toBe(packets[1]);
  expect(signTransactions).toHaveBeenCalledTimes(2);
});

it("will not build an ATA for an off-curve wallet", async () => {
  await expect(buildWithdraw(c, owner, sponsor, dest, 1n, lifetime)).rejects.toMatchObject({
    code: "destination",
  });
});

it("remembers A across two tabs and an equal B after a reload using the real cash journal", async () => {
  const entries = new Map<string, string>();
  const storage = {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => {
      entries.set(key, value);
    },
  };
  const journal = () => cashJournal(storage, c, owner.address);
  const sent: string[] = [];
  let hashes = 0;
  const rpc = createSolanaRpcFromTransport((async ({ payload }) => {
    const { id, method } = payload as { id: number; method: string };
    const value =
      method === "getLatestBlockhash"
        ? { ...lifetime, blockhash: ++hashes <= 2 ? lifetime.blockhash : c.feed }
        : null;
    return { id, jsonrpc: "2.0", result: { context: { slot: 1 }, value } };
  }) as RpcTransport);
  const tab = () =>
    new CashOut(
      {
        actions: new SolanaGameActions(
          c,
          { base: rpc, rollup: rpc },
          {
            owners: [owner],
            sponsored: {
              sponsor,
              send: async (_, packet) => {
                sent.push(packet);
                return "confirmed";
              },
            },
          },
        ),
        clock: { nowMs: Date.now, sleep: vi.fn() },
        store: {
          locate: async () => ({ where: "base", player }),
          tradeState: vi.fn(),
          leaderboard: vi.fn(),
          openPositions: vi.fn(),
        },
      },
      journal(),
    );
  const request = {
    id: "A",
    owner: owner.address,
    destination: recipient,
    amount: 1n,
    rejoin: false,
  };
  await journal().save({ ...request, stage: "withdraw" });
  const first = await journal().load();
  const stale = await journal().load();
  if (!first || !stale) throw Error("Missing withdrawal A");
  const other = tab();
  await tab().resume(first);
  await tab().start({ ...request, id: "B" });
  await expect(other.resume(stale)).rejects.toThrow();
  await expect(tab().start(request)).rejects.toThrow();
  expect(sent).toHaveLength(2);
  expect(sent[1]).not.toBe(sent[0]);
  expect((await journal().load())?.completedIds).toEqual(["A", "B"]);
});
