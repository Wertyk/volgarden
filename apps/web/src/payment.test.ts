import { getBase58Decoder } from "@solana/kit";
import {
  cashJournal,
  createConfig,
  type GardenRpc,
  getWithdrawInstructionDataEncoder,
  SYSTEM_PROGRAM,
  tokenAccount,
  WIF,
} from "@volgarden/solana";
import { expect, it } from "vitest";
import { findPayment } from "./device";
import type { WithdrawalState } from "./session";

it("recovers the payment from an interrupted relay or a legacy journal, skipping rejoin and unrelated transfers", async () => {
  const config = await createConfig({ admin: SYSTEM_PROGRAM });
  const player = await config.player(SYSTEM_PROGRAM);
  const ata = await tokenAccount(WIF, config.mint);
  const state: WithdrawalState = {
    id: "original",
    stage: "rejoin",
    rejoin: true,
    owner: SYSTEM_PROGRAM,
    amount: 123450000n,
    destination: WIF,
  };
  const entry = (signature: string, signer: string, amount: bigint, target = ata) => ({
    meta: { err: null },
    transaction: {
      signatures: [signature, signer],
      message: {
        accountKeys: [config.program, SYSTEM_PROGRAM, config.market, player, target],
        instructions: [
          {
            data: getBase58Decoder().decode(getWithdrawInstructionDataEncoder().encode({ amount })),
            accounts: [1, 2, 3, 0, 0, 0, 4, 0],
            programIdIndex: 0,
          },
        ],
      },
    },
  });
  const entries = [
    entry("return", "rejoin", 0n),
    entry("other", "other", state.amount, SYSTEM_PROGRAM),
    entry("different", "other", 100000n),
    entry("payment", "match", state.amount),
  ];
  const rpc = {
    getSignaturesForAddress: () => ({
      send: async () =>
        entries.map(({ transaction }) => ({ signature: transaction.signatures[0] })),
    }),
    getTransaction: (sig: string) => ({
      send: async () => entries.find(({ transaction }) => transaction.signatures[0] === sig),
    }),
  } as unknown as GardenRpc;
  expect(await findPayment(rpc, config, state)).toBe("payment");
  state.payment = `sponsored:${player}:match`;
  expect(await findPayment(rpc, config, state)).toBe("payment");
  state.payment = `sponsored:${player}:absent`;
  expect(await findPayment(rpc, config, state)).toBeUndefined();
  const cached = new Map<string, string>();
  const storage = {
    getItem: (key: string) => cached.get(key) ?? null,
    setItem: (key: string, value: string) => {
      cached.set(key, value);
    },
  };
  state.payment = `sponsored:${player}:match`;
  expect(await findPayment(rpc, config, state, storage)).toBe("payment");
  entries.length = 0;
  expect(await findPayment(rpc, config, state, storage)).toBe("payment");
  expect(await findPayment(rpc, config, { ...state, id: "next" }, storage)).toBeUndefined();
  const journal = cashJournal(storage, config, state.owner);
  state.payment = "payment";
  await journal.save(state);
  expect(await journal.load()).toEqual(state);
});
