import { setTimeout as sleep } from "node:timers/promises";
import {
  type Address,
  createSolanaRpc,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  type Instruction,
  type KeyPairSigner,
  type Signature,
} from "@solana/kit";
import { explorerLink, isDirectRefusal, signInstruction } from "@volgarden/solana";

export type Layer = "base" | "er";
export type Receipt = {
  layer: Layer;
  signature: Signature;
  explorer: string;
  startedMs: number;
  lastValidBlockHeight: number;
  slot?: number;
  latencyMs?: number;
  outcome?: "confirmed" | "IncorrectAuthority" | "failed" | "expired";
  feeLamports?: number;
};

export const rpcTimeout = () => ({ abortSignal: AbortSignal.timeout(12_000) });

export async function until<T>(
  label: string,
  read: () => Promise<T | undefined>,
  interval = 250,
  timeout = 90_000,
): Promise<T> {
  const end = Date.now() + timeout;
  do {
    const result = await read();
    if (result !== undefined) return result;
    await sleep(interval);
  } while (Date.now() < end);
  throw new Error(`Timed out waiting for ${label}`);
}

export class Network {
  readonly rpc;
  constructor(
    readonly layer: Layer,
    readonly url: string,
    private readonly transactions: Record<string, Receipt>,
    private readonly save: () => void,
  ) {
    this.rpc = createSolanaRpc(url);
  }

  async account(key: Address) {
    return (
      await this.rpc
        .getAccountInfo(key, { encoding: "base64", commitment: "confirmed" })
        .send(rpcTimeout())
    ).value;
  }

  async delegated(key: Address) {
    const response = await fetch(this.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getDelegationStatus", params: [key] }),
      signal: AbortSignal.timeout(12_000),
    });
    const body = (await response.json()) as {
      result?: { isDelegated: boolean };
      error?: { message: string };
    };
    if (!body.result) throw new Error(body.error?.message ?? "No ER delegation status");
    return body.result.isDelegated;
  }

  async details(sig: Signature) {
    return this.rpc
      .getTransaction(sig, {
        commitment: "confirmed",
        encoding: "json",
        maxSupportedTransactionVersion: 0,
      })
      .send(rpcTimeout());
  }

  async captureFee(name: string) {
    const receipt = this.transactions[name];
    if (receipt.feeLamports === undefined) {
      receipt.feeLamports = await until(
        `${name} transaction fee`,
        async () => {
          const tx = await this.details(receipt.signature);
          return tx?.meta ? Number(tx.meta.fee) : undefined;
        },
        100,
        15_000,
      );
      this.save();
    }
    if (receipt.feeLamports !== 0) throw new Error(`${name} cost ${receipt.feeLamports} lamports`);
  }

  // Reconcile an interrupted send before reading counters or deciding to submit again.
  async confirm(name: string, recovering = false) {
    const receipt = this.transactions[name];
    if (receipt.outcome) return;
    const sig = receipt.signature;
    const result = await until(
      `${name} (${sig})`,
      async () => {
        const status = (
          await this.rpc
            .getSignatureStatuses([sig], { searchTransactionHistory: recovering })
            .send(rpcTimeout())
        ).value[0];
        if (
          status &&
          (this.layer === "er" ||
            status.err ||
            status.confirmationStatus === "confirmed" ||
            status.confirmationStatus === "finalized")
        )
          return status;
        if (!status && recovering) {
          const height = await this.rpc
            .getBlockHeight({ commitment: "confirmed" })
            .send(rpcTimeout());
          if (height > receipt.lastValidBlockHeight) return null;
        }
      },
      this.layer === "er" ? 40 : 500,
      this.layer === "er" ? 20_000 : 75_000,
    );
    if (!result) {
      receipt.outcome = "expired";
      this.save();
      return;
    }
    receipt.slot = Number(result.slot);
    if (!recovering) receipt.latencyMs = Date.now() - receipt.startedMs;
    const expected = name === "directTick";
    if (expected ? !isDirectRefusal(result.err) : result.err !== null) {
      receipt.outcome = "failed";
      this.save();
      throw new Error(
        `${name}: ${result.err ? JSON.stringify(result.err, jsonNumbers) : "direct tick was accepted"}`,
      );
    }
    receipt.outcome = expected ? "IncorrectAuthority" : "confirmed";
    this.save();
    console.log(name, receipt.outcome, receipt.explorer);
  }

  async send(name: string, payer: KeyPairSigner, ix: Instruction) {
    const old = this.transactions[name];
    if (old && old.outcome !== "failed" && old.outcome !== "expired") {
      if (!old.outcome) throw new Error(`Unreconciled ${name}`);
      return;
    }
    // A rapid series of identical pokes can otherwise produce the same signature.
    const { tx, signature, lifetime } = await until(
      "new blockhash",
      async () => {
        const lifetime = (
          await this.rpc.getLatestBlockhash({ commitment: "confirmed" }).send(rpcTimeout())
        ).value;
        const tx = await signInstruction(payer, ix, lifetime);
        const signature = getSignatureFromTransaction(tx);
        if (Object.values(this.transactions).some((t) => t.signature === signature)) return;
        return { tx, signature, lifetime };
      },
      30,
      10_000,
    );
    this.transactions[name] = {
      layer: this.layer,
      signature,
      explorer: explorerLink(signature, this.layer === "er" ? this.url : undefined),
      startedMs: Date.now(),
      lastValidBlockHeight: Number(lifetime.lastValidBlockHeight),
    };
    this.save();
    try {
      const returned = await this.rpc
        .sendTransaction(getBase64EncodedWireTransaction(tx), {
          encoding: "base64",
          preflightCommitment: "confirmed",
          skipPreflight: name === "directTick",
        })
        .send(rpcTimeout());
      if (returned !== signature) throw new Error("RPC returned a different signature");
      await this.confirm(name);
    } catch (error) {
      const logs = (error as { context?: { logs?: string[] } }).context?.logs;
      if (logs && this.layer === "base") {
        this.transactions[name].outcome = "failed";
        this.save();
      }
      console.error(
        name,
        signature,
        logs ??
          (await this.details(signature).catch(() => null))?.meta?.logMessages ??
          "No RPC logs available",
      );
      throw error;
    }
  }
}

export function jsonNumbers(_key: string, value: unknown) {
  return typeof value === "bigint" ? value.toString() : value;
}
