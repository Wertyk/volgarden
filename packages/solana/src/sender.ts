import {
  type BlockhashLifetimeConstraint,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  type Instruction,
  signature,
  type TransactionPartialSigner,
} from "@solana/kit";
import {
  type BeforeSend,
  GameError,
  type Pending,
  retryRead,
  type TradeGuard,
  type TxStatus,
  waitFor,
} from "@volgarden/application";
import type { GardenRpc } from "./config";
import { programError } from "./events";
import { readRpc, systemClock } from "./runtime";
import { signInstructions } from "./transactions";

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
function failure(err: unknown): never {
  const code = programError(err);
  if (code) throw new GameError(code);
  throw Error("Transaction failed");
}

export class TransactionSender {
  private cache?: { until: number; value: Promise<BlockhashLifetimeConstraint> };
  private readonly recent = new Map<string, number>();
  constructor(
    private readonly rpc: GardenRpc,
    private readonly layer: "base" | "rollup",
    private readonly timeoutMs = layer === "base" ? 45000 : 10000,
  ) {}
  warm() {
    const now = Date.now();
    if (this.cache && now < this.cache.until) return this.cache.value;
    const value = retryRead(systemClock, () =>
      readRpc(
        (abortSignal) =>
          this.rpc.getLatestBlockhash({ commitment: "confirmed" }).send({ abortSignal }),
        this.timeoutMs,
      ),
    ).then((r) => r.value);
    this.cache = { until: now + 15000, value };
    void value.catch(() => {
      if (this.cache?.value === value) this.cache = undefined;
    });
    return value;
  }
  private readonly withdrawals = new Set<string>();
  async withdrawalLifetime(used: readonly string[]) {
    const deadline = Date.now() + this.timeoutMs;
    do {
      const lifetime = await this.warm();
      if (!this.withdrawals.has(lifetime.blockhash) && !used.includes(lifetime.blockhash)) {
        this.withdrawals.add(lifetime.blockhash);
        return lifetime;
      }
      this.cache = undefined;
      await pause(75);
    } while (Date.now() < deadline);
    throw Error("Waiting for a new blockhash");
  }
  keepWarm() {
    const refresh = () => void this.warm().catch(() => {});
    refresh();
    const timer = setInterval(refresh, 5000);
    return () => clearInterval(timer);
  }
  private async check(id: string, signal: AbortSignal) {
    const {
      value: [status],
    } = await this.rpc
      .getSignatureStatuses([signature(id)], { searchTransactionHistory: true })
      .send({ abortSignal: signal });
    return status;
  }
  status(tx: Pending, remainingMs = this.timeoutMs): Promise<TxStatus> {
    return readRpc<TxStatus>(
      async (signal) => {
        const result = await this.check(tx.signature, signal);
        if (result) {
          if (result.confirmationStatus === "processed") return "pending";
          return result.err ? "failed" : "confirmed";
        }
        const height = await this.rpc
          .getBlockHeight({ commitment: "finalized" })
          .send({ abortSignal: signal });
        return height > tx.lastValidBlockHeight ? "expired" : "pending";
      },
      Math.min(remainingMs, this.timeoutMs),
    );
  }
  async send(
    payer: TransactionPartialSigner,
    instructions: readonly Instruction[],
    beforeSend?: BeforeSend,
    withdrawalHashes?: readonly string[],
    checkTrade?: TradeGuard,
  ) {
    const deadline = Date.now() + this.timeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const signal = controller.signal;
    try {
      for (const [id, expiry] of this.recent) if (expiry <= Date.now()) this.recent.delete(id);
      for (;;) {
        const lifetime = await (withdrawalHashes
          ? this.withdrawalLifetime(withdrawalHashes)
          : this.warm());
        if (checkTrade) await checkTrade();
        const signed = await signInstructions(payer, instructions, lifetime);
        const id = getSignatureFromTransaction(signed);
        if (signal.aborted || Date.now() >= deadline) {
          // A suspended trade can expire during signing, before any send.
          if (checkTrade) await checkTrade();
          throw Error("Transaction timed out");
        }
        // Identical instructions under one cached blockhash have identical signatures.
        if (this.recent.has(id)) {
          this.cache = undefined;
          await pause(75);
          continue;
        }
        this.recent.set(id, Date.now() + 60000);
        try {
          await beforeSend?.({ signature: id, ...lifetime });
          if (checkTrade) await checkTrade();
          if (signal.aborted || Date.now() >= deadline) throw Error("Transaction timed out");
        } catch (error) {
          // No broadcast was attempted. A fresh click can reuse this blockhash.
          this.recent.delete(id);
          throw error;
        }
        const sent = await this.rpc
          .sendTransaction(getBase64EncodedWireTransaction(signed), {
            encoding: "base64",
            skipPreflight: this.layer === "rollup",
            preflightCommitment: "confirmed",
            maxRetries: this.layer === "rollup" ? 0n : 3n,
          })
          .send({ abortSignal: signal });
        if (sent !== id) throw Error("Signature mismatch");
        const status = await waitFor(
          systemClock,
          async (remaining) => {
            const result = await readRpc((signal) => this.check(id, signal), remaining);
            if (
              result?.err ||
              result?.confirmationStatus === "confirmed" ||
              result?.confirmationStatus === "finalized"
            )
              return result;
          },
          { deadline, interval: this.layer === "base" ? 350 : 75 },
        );
        if (status.err) failure(status.err);
        return id;
      }
    } catch (err) {
      if (err instanceof GameError) throw err;
      if (signal.aborted || Date.now() >= deadline) throw Error("Transaction timed out");
      if (programError(err)) failure(err);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
  async logs(id: string) {
    const meta = await waitFor(
      systemClock,
      async (remaining) => {
        const tx = await readRpc(
          (abortSignal) =>
            this.rpc
              .getTransaction(signature(id), {
                commitment: "confirmed",
                encoding: "json",
                maxSupportedTransactionVersion: 1,
              })
              .send({ abortSignal }),
          remaining,
        );
        if (tx?.meta?.err || tx?.meta?.logMessages) return tx.meta;
      },
      { deadline: Date.now() + this.timeoutMs, interval: 100 },
    );
    if (meta.err) failure(meta.err);
    if (!meta.logMessages) throw Error("Confirmed transaction logs unavailable");
    return meta.logMessages;
  }
}
