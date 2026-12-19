import { setTimeout as pause } from "node:timers/promises";
import {
  type Address,
  type Base64EncodedWireTransaction,
  type Blockhash,
  getAddressDecoder,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  type KeyPairSigner,
  type Signature,
  signTransaction,
} from "@solana/kit";
import type { PlayerStore } from "@volgarden/application";
import {
  type CheckedSponsored,
  checkSponsored,
  fetchAccount,
  type GardenConfig,
  type GardenRpc,
  type SponsoredKind,
  TOKEN_PROGRAM,
} from "@volgarden/solana";
import { Duplicate } from "./sponsor";

interface Chain {
  fresh(hash: Blockhash): Promise<boolean>;
  seen(id: Signature): Promise<boolean>;
  validate(tx: CheckedSponsored): Promise<boolean>;
  send(packet: Base64EncodedWireTransaction, id: Signature): Promise<void>;
}
export class Refused extends Error {}
export class CoSigner {
  private recent = new Map<string, number>();
  constructor(
    private c: GardenConfig,
    private sponsor: KeyPairSigner,
    private chain: Chain,
  ) {}
  async send(kind: SponsoredKind, packet: string, reserve?: (id: string) => void) {
    const result = await checkSponsored(this.c, kind, packet, this.sponsor.address);
    if (!result.ok) throw new Refused(result.error);
    if (!(await this.chain.validate(result))) throw new Refused("account");
    if (!(await this.chain.fresh(result.blockhash))) throw new Refused("stale");
    const signed = await signTransaction([this.sponsor.keyPair], result.transaction);
    const id = getSignatureFromTransaction(signed);
    for (const [key, until] of this.recent) if (until <= Date.now()) this.recent.delete(key);
    if ((await this.chain.seen(id)) || this.recent.has(id)) throw new Duplicate();
    reserve?.(id);
    this.recent.set(id, Date.now() + 180000);
    await this.chain.send(getBase64EncodedWireTransaction(signed), id);
    return id;
  }
}

export function validDestination(
  c: GardenConfig,
  account: { owner: string; data: readonly [string, string] } | null,
  recipient?: Address,
) {
  if (!account) return !!recipient;
  if (account.owner !== TOKEN_PROGRAM || account.data[1] !== "base64") return false;
  const bytes = Buffer.from(account.data[0], "base64");
  const decode = getAddressDecoder();
  return (
    bytes.length === 165 &&
    bytes[108] === 1 &&
    decode.decode(bytes) === c.mint &&
    (!recipient || decode.decode(bytes, 32) === recipient)
  );
}

export function relayChain(c: GardenConfig, rpc: GardenRpc, store: PlayerStore): Chain {
  const options = () => ({ abortSignal: AbortSignal.timeout(8000) });
  const status = async (id: Signature) =>
    (await rpc.getSignatureStatuses([id], { searchTransactionHistory: true }).send(options()))
      .value[0];
  return {
    fresh: async (hash) =>
      (await rpc.isBlockhashValid(hash, { commitment: "confirmed" }).send(options())).value,
    seen: async (id) => !!(await status(id)),
    async validate({ owner, destination, amount, recipient }) {
      const player = await store.locate(owner);
      if (player.where !== "base") return false;
      if (!destination) return true;
      if (!amount || player.player.balance < amount) return false;
      return validDestination(c, (await fetchAccount(rpc, destination)).value, recipient);
    },
    async send(packet, id) {
      const sent = await rpc
        .sendTransaction(packet, {
          encoding: "base64",
          preflightCommitment: "confirmed",
          maxRetries: 3n,
        })
        .send(options());
      if (sent !== id) throw Error("Signature mismatch");
      const deadline = Date.now() + 40000;
      while (Date.now() < deadline) {
        const result = await status(id);
        if (result?.err) throw new Refused("failed");
        if (
          result?.confirmationStatus === "confirmed" ||
          result?.confirmationStatus === "finalized"
        )
          return;
        await pause(450);
      }
      throw Error("Confirmation timed out");
    },
  };
}
