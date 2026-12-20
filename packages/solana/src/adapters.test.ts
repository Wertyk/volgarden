import {
  assertIsFullySignedTransaction,
  createSolanaRpcFromTransport,
  generateKeyPairSigner,
  getAddressEncoder,
  getBase64Decoder,
  getBase64Encoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  type RpcTransport,
} from "@solana/kit";
import { GameError } from "@volgarden/application";
import { afterEach, expect, it, vi } from "vitest";
import { player } from "../../domain/test/fixtures";
import {
  cashJournal,
  createConfig,
  DELEGATION_PROGRAM_ID,
  decodeEvents,
  findPlayerPda,
  type GardenRpc,
  getBuyInstructionAsync,
  getJoinInstructionAsync,
  getPlayerEncoder,
  getTradedEventEncoder,
  MARKET_DISCRIMINATOR,
  programError,
  type SocketHandlers,
  SolanaGameActions,
  SolanaMarketFeed,
  SolanaPlayerStore,
  signerFromBytes,
  signInstructions,
  TransactionSender,
  tokenAccount,
  VALIDATOR,
  WIF,
} from "./index";

const config = await createConfig({ admin: VALIDATOR });
const base64 = getBase64Decoder();
const context = (value: unknown, slot = 1) => ({ context: { slot }, value });
function rpc(reply: (method: string, params: unknown[]) => unknown) {
  const transport = async ({ payload }: { payload: unknown }) => {
    const { id, method, params } = payload as { id: string; method: string; params: unknown[] };
    return { jsonrpc: "2.0", id, result: await reply(method, params) };
  };
  return createSolanaRpcFromTransport(transport as RpcTransport);
}
function account(data: string, owner: string = config.program) {
  return {
    owner,
    data: [data, "base64"],
    lamports: 1,
    executable: false,
    rentEpoch: 0,
    space: 3816,
  };
}
function marketAccount() {
  const bytes = new Uint8Array(3816);
  bytes.set(MARKET_DISCRIMINATOR);
  bytes.set(getAddressEncoder().encode(config.admin), 8);
  bytes.set(getAddressEncoder().encode(config.feed), 40);
  bytes.set(getAddressEncoder().encode(config.mint), 136);
  bytes[171] = 1;
  return account(base64.decode(bytes));
}
const marketData = marketAccount();
const notification = (slot: number, value = marketData) =>
  JSON.stringify({
    jsonrpc: "2.0",
    method: "accountNotification",
    params: { subscription: 12, result: context(value, slot) },
  });
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("subscribes, ignores corrupt and regressing frames, recovers on drop and 3s silence, cancels cleanly", async () => {
  vi.useFakeTimers();
  const sockets: SocketHandlers[] = [];
  const close = vi.fn();
  const send = vi.fn();
  let reads = 0;
  const feed = new SolanaMarketFeed(
    config,
    rpc(() => context(marketData, ++reads === 1 ? 10 : 17)),
    (_url, handlers) => {
      sockets.push(handlers);
      return { send, close };
    },
    { next: () => 0 },
  );
  const slots: bigint[] = [];
  const states: string[] = [];
  const stop = feed.subscribe(
    (s) => slots.push(s.slot),
    (s) => states.push(s),
  );
  const open = async (i: number) => {
    sockets[i].open();
    const request = JSON.parse(send.mock.lastCall?.[0]);
    expect(request.method).toBe("accountSubscribe");
    expect(request.params[0]).toBe(config.market);
    sockets[i].message(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: 12 }));
    await vi.advanceTimersByTimeAsync(0);
  };
  await open(0);
  const first = sockets[0];
  first.message(notification(12));
  first.message(notification(11));
  first.message("not json");
  first.message(notification(13, account("AAAA")));
  expect(slots).toEqual([10n, 12n]);
  first.drop();
  await vi.advanceTimersByTimeAsync(1000);
  await open(1);
  first.message(notification(50));
  sockets[1].message(notification(19));
  await vi.advanceTimersByTimeAsync(2999);
  expect(sockets).toHaveLength(2);
  sockets[1].message("bad");
  await vi.advanceTimersByTimeAsync(1001);
  await open(2);
  expect(reads).toBe(3);
  expect(slots).toEqual([10n, 12n, 17n, 19n]);
  expect(states).toContain("reconnecting");
  stop();
  sockets[2].drop();
  await vi.advanceTimersByTimeAsync(20000);
  expect(sockets).toHaveLength(3);
  expect(states.at(-1)).toBe("closed");
  expect(close).toHaveBeenCalledTimes(3);
});
it("aborts one stalled player poll after three seconds and ignores a late reply", async () => {
  vi.useFakeTimers();
  const base = rpc(async () => {
    await new Promise((resolve) => setTimeout(resolve, 600));
    return context(account("", DELEGATION_PROGRAM_ID));
  });
  let signal: AbortSignal | undefined;
  const late = vi.fn();
  const rollup = {
    getAccountInfo: () => ({
      send: ({ abortSignal }: { abortSignal: AbortSignal }) => {
        signal = abortSignal;
        return new Promise((resolve) => {
          abortSignal.addEventListener("abort", () =>
            setTimeout(() => {
              late();
              resolve(context(null));
            }, 100),
          );
        });
      },
    }),
  } as unknown as GardenRpc;
  const store = new SolanaPlayerStore({ ...config, player: async () => WIF }, { base, rollup });
  const result = store.locate(WIF).catch((error) => error);
  await vi.advanceTimersByTimeAsync(2999);
  expect(signal?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(signal?.aborted).toBe(true);
  expect(await result).toBeInstanceOf(Error);
  expect(late).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(100);
  expect(late).toHaveBeenCalledOnce();
});

it.each(["base", "rollup"])("treats a foreign owner on %s as a definite answer", async (layer) => {
  const foreign = rpc(() => context(account("", VALIDATOR)));
  const delegated = rpc(() => context(account("", DELEGATION_PROGRAM_ID)));
  const store = new SolanaPlayerStore(config, {
    base: layer === "base" ? foreign : delegated,
    rollup: foreign,
  });
  await expect(store.locate(WIF)).rejects.toBeInstanceOf(GameError);
});

it("scans only matching players and prefers the base owner after exit", async () => {
  const owner = WIF;
  const [pubkey] = await findPlayerPda({ market: config.market, owner });
  const data = (balance: bigint) =>
    account(
      base64.decode(
        getPlayerEncoder().encode({
          owner,
          market: config.market,
          bump: 1,
          padding: new Uint8Array(7),
          state: { ...player, balance, storm: 2n },
        }),
      ),
    );
  const er = rpc((method, args) => {
    if (method === "getAccountInfo") return context(data(1n));
    expect(method).toBe("getProgramAccounts");
    expect(args[0]).toBe(config.program);
    expect(args[1]).toMatchObject({
      filters: [
        { dataSize: 168n },
        { memcmp: { offset: 0n, bytes: expect.any(String) } },
        { memcmp: { offset: 40n, bytes: config.market } },
      ],
    });
    return [{ pubkey, account: data(1n) }];
  });
  let delegated = true;
  const base = rpc((method) => {
    const value = data(9n);
    if (method === "getAccountInfo")
      return context(delegated ? { ...value, owner: DELEGATION_PROGRAM_ID } : value);
    return delegated ? [] : [{ pubkey, account: value }];
  });
  const store = new SolanaPlayerStore(config, { base, rollup: er });
  expect(await store.locate(owner)).toMatchObject({ where: "rollup", player: { balance: 1n } });
  expect(await store.openPositions()).toMatchObject([{ owner, storm: 2n }]);
  delegated = false;
  expect(await store.locate(owner)).toMatchObject({ where: "base", player: { balance: 9n } });
  expect(await store.leaderboard()).toMatchObject([{ owner, balance: 9n }]);
});

it("imports a seed and CLI array and redacts malformed or inconsistent secret bytes", async () => {
  const seed = new Uint8Array(32).fill(167);
  const signer = await signerFromBytes(seed);
  const cli = [...seed, ...getAddressEncoder().encode(signer.address)];
  expect((await signerFromBytes(cli)).address).toBe(signer.address);
  const log = vi.spyOn(console, "error");
  for (const bad of [
    cli.slice(1),
    [...seed, ...seed],
    [-1, ...cli.slice(1)],
    [256, ...cli.slice(1)],
  ]) {
    await expect(signerFromBytes(bad)).rejects.toThrow(/^Invalid signing key$/);
  }
  expect(log).not.toHaveBeenCalled();
});

const trade = {
  at: 100n,
  market: config.market,
  owner: WIF,
  seasonId: 1n,
  side: 0,
  buy: true,
  amount: 20000n,
  shares: 34567n,
  fee: 200n,
  stormReserve: 10n,
  calmReserve: 5n,
};
const line = `Program data: ${base64.decode(getTradedEventEncoder().encode(trade))}`;
const logs = [
  `Program ${config.program} invoke [1]`,
  `Program ${WIF} invoke [2]`,
  line,
  `Program ${WIF} success`,
  "Program data: !!!",
  line,
  `Program ${config.program} success`,
];
it("scopes events to VolGarden invocations and tolerates malformed data", () => {
  expect(decodeEvents(logs)).toEqual([{ kind: "Traded", data: trade }]);
  expect(programError({ InstructionError: [0n, { Custom: 6019n }] })).toBe("Slippage");
  expect(
    programError({
      context: {
        logs: ["Program log: AnchorError occurred. Error Code: TradingClosed. Error Number: 6014."],
      },
    }),
  ).toBe("TradingClosed");
  expect(programError({ InstructionError: [0, { Custom: 1 }] })).toBeUndefined();
});

function mockSender(status: unknown, failOnce: string[] = []) {
  const calls: string[] = [];
  const transport = rpc((method, args) => {
    calls.push(method);
    if (failOnce.includes(method) && calls.indexOf(method) === calls.length - 1)
      throw Error("offline");
    switch (method) {
      case "getLatestBlockhash":
        return context({
          blockhash: "11111111111111111111111111111111",
          lastValidBlockHeight: 100,
        });
      case "sendTransaction": {
        const tx = getTransactionDecoder().decode(getBase64Encoder().encode(String(args[0])));
        assertIsFullySignedTransaction(tx);
        return getSignatureFromTransaction(tx);
      }
      case "getSignatureStatuses":
        return context([status]);
      case "getTransaction":
        expect(args[1]).toMatchObject({ maxSupportedTransactionVersion: 1 });
        return { meta: { logMessages: logs, err: null } };
      case "getBlockHeight":
        return 90;
      default:
        throw Error(method);
    }
  });
  const sender = new TransactionSender(transport, "rollup", 500);
  return { sender, calls, transport };
}
it("retries blockhash, confirmation and fill reads without sending twice", async () => {
  const payer = await generateKeyPairSigner();
  const ix = await getJoinInstructionAsync({ payer, owner: WIF, market: config.market });
  const reads = ["getLatestBlockhash", "getSignatureStatuses", "getTransaction"];
  const { sender, calls } = mockSender({ confirmationStatus: "confirmed", err: null }, reads);
  const id = await sender.send(payer, [ix]);
  expect(await sender.logs(id)).toEqual(logs);
  expect(calls.filter((method) => method === "sendTransaction")).toHaveLength(1);
  for (const read of reads) expect(calls.filter((method) => method === read)).toHaveLength(2);
});

it("does not retry a transaction when the send response is lost", async () => {
  const payer = await generateKeyPairSigner();
  const ix = await getJoinInstructionAsync({ payer, owner: WIF, market: config.market });
  const { sender, calls } = mockSender(null, ["sendTransaction"]);
  await expect(sender.send(payer, [ix])).rejects.toThrow("offline");
  expect(calls).toEqual(["getLatestBlockhash", "sendTransaction"]);
});

it("uses the warmed blockhash, journals before sending and checks program errors at confirmation", async () => {
  const payer = await generateKeyPairSigner();
  const ix = await getBuyInstructionAsync({
    owner: payer,
    market: config.market,
    amount: 20000n,
    side: 0,
    minOut: 0n,
  });
  const { sender, calls } = mockSender({
    confirmationStatus: "confirmed",
    err: { InstructionError: [0, { Custom: 6017 }] },
  });
  await Promise.all([sender.warm(), sender.warm()]);
  await expect(
    sender.send(payer, [ix], async (tx) => {
      expect(tx.signature.length).toBeGreaterThan(50);
      expect(calls).toEqual(["getLatestBlockhash"]);
    }),
  ).rejects.toMatchObject({ code: "InsufficientBalance" });
  expect(calls.filter((s) => s === "getLatestBlockhash")).toHaveLength(1);
});
it("times out a missing transaction", async () => {
  vi.useFakeTimers();
  const payer = await generateKeyPairSigner();
  const ix = await getJoinInstructionAsync({ payer, owner: WIF, market: config.market });
  const { sender } = mockSender(null);
  const check = expect(sender.send(payer, [ix])).rejects.toThrow(/timed out/i);
  await vi.advanceTimersByTimeAsync(1000);
  await check;
});
it("derives the vault used by the sponsored join, reads the actual fill from logs", async () => {
  const sponsor = await generateKeyPairSigner();
  const ix = await getJoinInstructionAsync({ payer: sponsor, owner: WIF, market: config.market });
  expect(ix.accounts.map((a) => a.address)).toContain(config.vault);
  const { transport, sender } = mockSender({ confirmationStatus: "confirmed", err: null });
  const actions = new SolanaGameActions(
    config,
    { base: transport, rollup: transport },
    { sponsor, owners: [sponsor] },
    { rollup: sender, base: new TransactionSender(transport, "base") },
  );
  await actions.join(WIF);
  const event = { ...trade, owner: sponsor.address };
  const ownLogs = logs.map((s) =>
    s === line ? `Program data: ${base64.decode(getTradedEventEncoder().encode(event))}` : s,
  );
  const read = vi.spyOn(sender, "logs").mockResolvedValue(ownLogs);
  expect(await actions.buy(sponsor.address, "storm", 20000n, 0n)).toMatchObject({
    out: 34567n,
    fee: 200n,
  });
  expect(read).toHaveBeenCalledOnce();
});

it("sponsors a wallet ATA and withdrawal together, with a separate device signature", async () => {
  const payer = await generateKeyPairSigner();
  const owner = await generateKeyPairSigner();
  const { transport } = mockSender({ confirmationStatus: "confirmed", err: null });
  const destination = vi
    .fn(() => context(null))
    .mockImplementationOnce(() => {
      throw Error("offline");
    });
  const clients = { base: rpc(destination), rollup: transport };
  const sponsor = { address: payer.address, signTransactions: payer.signTransactions };
  const base = new TransactionSender(transport, "base");
  const submit = vi.spyOn(base, "send");
  const actions = new SolanaGameActions(
    config,
    clients,
    { sponsor, owners: [owner] },
    { base, rollup: new TransactionSender(transport, "rollup") },
  );
  const save = vi.fn(async () => {});
  await actions.withdraw(owner.address, owner.address, 100n, save);
  expect(submit).toHaveBeenCalledOnce();
  expect(save).toHaveBeenCalledOnce();
  const [feePayer, instructions] = submit.mock.calls[0];
  expect(feePayer.address).toBe(payer.address);
  expect(instructions).toHaveLength(2);
  const ata = await tokenAccount(owner.address, config.mint);
  expect(instructions[0].accounts?.[1].address).toBe(ata);
  expect(instructions[1].accounts?.some((a) => a.address === ata)).toBe(true);
  const signed = await signInstructions(feePayer, instructions, await base.warm());
  expect(Object.keys(signed.signatures)).toEqual([payer.address, owner.address]);
});

it.each([20, 22, "timeout"])(
  "ignores HTTP result %s racing with a notification at 22",
  async (slot) => {
    vi.useFakeTimers();
    const deferred = Promise.withResolvers<unknown>();
    const sockets: SocketHandlers[] = [];
    const feed = new SolanaMarketFeed(
      config,
      rpc(() => deferred.promise),
      (_, handlers) => {
        sockets.push(handlers);
        return { close: vi.fn(), send: vi.fn() };
      },
    );
    const slots: bigint[] = [];
    const stop = feed.subscribe(
      (s) => slots.push(s.slot),
      () => {},
    );
    sockets[0].open();
    sockets[0].message(JSON.stringify({ id: 1, jsonrpc: "2.0", result: 12 }));
    sockets[0].message(notification(22));
    if (slot === "timeout") deferred.reject(Error("timeout"));
    else deferred.resolve(context(marketData, Number(slot)));
    await vi.advanceTimersByTimeAsync(1);
    sockets[0].message(notification(23));
    sockets[0].drop();
    stop();
    await vi.advanceTimersByTimeAsync(10000);
    expect(slots).toEqual([22n, 23n]);
    expect(sockets).toHaveLength(1);
  },
);

it("restores a pending cash-out from string storage and isolates each owner", async () => {
  const entries = new Map<string, string>();
  const storage = {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => {
      entries.set(key, value);
    },
  };
  const state = {
    id: "request",
    owner: WIF,
    destination: VALIDATOR,
    amount: 2n ** 60n,
    rejoin: true,
    stage: "withdraw" as const,
    pending: { signature: "pending", lastValidBlockHeight: 500n },
    balanceBeforeSend: 2n ** 61n,
  };
  await cashJournal(storage, config, WIF).save(state);
  expect(await cashJournal(storage, config, WIF).load()).toEqual(state);
  expect(await cashJournal(storage, config, VALIDATOR).load()).toBeUndefined();
});

it("refreshes the hash for repeated identical clicks and cleans up the refresh timer", async () => {
  const owner = await generateKeyPairSigner();
  const ix = await getBuyInstructionAsync({
    owner,
    market: config.market,
    amount: 20000n,
    side: 0,
    minOut: 0n,
  });
  let hashes = 0;
  const client = rpc((method, args) => {
    if (method === "getLatestBlockhash")
      return context({ blockhash: ++hashes === 1 ? WIF : VALIDATOR, lastValidBlockHeight: 1000 });
    if (method === "getSignatureStatuses")
      return context([{ confirmationStatus: "confirmed", err: null }]);
    if (method === "sendTransaction") {
      const tx = getTransactionDecoder().decode(getBase64Encoder().encode(String(args[0])));
      assertIsFullySignedTransaction(tx);
      return getSignatureFromTransaction(tx);
    }
    throw Error(method);
  });
  const s = new TransactionSender(client, "rollup");
  const stop = s.keepWarm();
  try {
    const first = await s.send(owner, [ix]);
    expect(await s.send(owner, [ix])).not.toBe(first);
    expect(hashes).toBe(2);
  } finally {
    stop();
  }
});

it("checks bot attendance again immediately before broadcast", async () => {
  const owner = await generateKeyPairSigner();
  const { transport, calls } = mockSender({ confirmationStatus: "confirmed", err: null });
  const actions = new SolanaGameActions(
    config,
    { base: transport, rollup: transport },
    {
      owners: [owner],
      beforeTrade: async () => {
        throw Error("No visitors");
      },
    },
  );
  await expect(actions.buy(owner.address, "storm", 1000000n, 0n)).rejects.toThrow("No visitors");
  expect(calls).not.toContain("sendTransaction");
});

it("rechecks the 100-slot crank repair boundary before sending the admin transaction", async () => {
  const { getMarketDecoder, getMarketEncoder } = await import("./generated");
  const m = getMarketDecoder().decode(getBase64Encoder().encode(marketData.data[0]));
  const admin = await generateKeyPairSigner();
  const c = await createConfig({ admin: admin.address });
  const data = account(
    base64.decode(
      getMarketEncoder().encode({
        ...m,
        admin: c.admin,
        mint: c.mint,
        crank: c.market,
        lastTickSlot: 10n,
      }),
    ),
  );
  let slot = 109;
  const rollup = rpc(() => context(data, slot));
  const actions = new SolanaGameActions(c, { base: rollup, rollup }, { admin });
  const send = vi.spyOn(actions.senders.rollup, "send").mockRejectedValue(Error("submitted"));
  await actions.repairCrank();
  expect(send).not.toHaveBeenCalled();
  slot = 110;
  await expect(actions.repairCrank()).rejects.toThrow("submitted");
  expect(send.mock.calls[0][1]).toHaveLength(3);
});

it("defaults to the SOL/USD market", () => {
  expect(config.feed).toBe("ENYwebBThHzmzwPLAQvCucUTsjyfBSZdD9ViXksS4jPu");
});

it.each([1, 2])(
  "FINAL-04 refuses at checkpoint %i around signing without broadcasting",
  async (stop) => {
    const payer = await generateKeyPairSigner();
    const owner = { ...payer, signTransactions: vi.fn(payer.signTransactions) };
    const { transport, calls } = mockSender({ confirmationStatus: "confirmed", err: null });
    const actions = new SolanaGameActions(
      config,
      { base: transport, rollup: transport },
      { owners: [owner] },
    );
    let count = 0;
    await expect(
      actions.buy(owner.address, "storm", 10000000n, 0n, async () => {
        if (++count === stop) throw Error("Order expired");
      }),
    ).rejects.toThrow("Order expired");
    expect(owner.signTransactions).toHaveBeenCalledTimes(stop - 1);
    expect(calls).not.toContain("sendTransaction");
  },
);

it("FINAL-04 checks again after asynchronous pre-send work", async () => {
  const owner = await generateKeyPairSigner();
  const { transport, calls } = mockSender({ confirmationStatus: "confirmed", err: null });
  let expired = false;
  const actions = new SolanaGameActions(
    config,
    { base: transport, rollup: transport },
    {
      owners: [owner],
      beforeTrade: async () => {
        expired = true;
      },
    },
  );
  await expect(
    actions.buy(owner.address, "storm", 10000000n, 0n, async () => {
      if (expired) throw Error("Expired before broadcast");
    }),
  ).rejects.toThrow("Expired before broadcast");
  expect(calls).not.toContain("sendTransaction");
});

it("FINAL-04 allows new consent for an identical order after a pre-send refusal", async () => {
  const owner = await generateKeyPairSigner();
  const { transport, sender, calls } = mockSender({ confirmationStatus: "confirmed", err: null });
  const actions = new SolanaGameActions(
    config,
    { base: transport, rollup: transport },
    { owners: [owner] },
    { base: sender, rollup: sender },
  );
  const event = { ...trade, owner: owner.address };
  vi.spyOn(sender, "logs").mockResolvedValue(
    logs.map((s) =>
      s === line ? `Program data: ${base64.decode(getTradedEventEncoder().encode(event))}` : s,
    ),
  );
  const check = vi
    .fn(async () => {})
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(Error("Order expired"));
  const buy = () => actions.buy(owner.address, "storm", 20000n, 0n, check);
  await expect(buy()).rejects.toThrow("Order expired");
  await expect(buy()).resolves.toMatchObject({ out: 34567n });
  expect(calls.filter((method) => method === "sendTransaction")).toHaveLength(1);
}, 2000);
