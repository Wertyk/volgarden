import { setTimeout as pause } from "node:timers/promises";
import {
  type Base64EncodedWireTransaction,
  type Blockhash,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  type KeyPairSigner,
  type Signature,
  signTransaction,
} from "@solana/kit";
import { GameError, type PlayerStore } from "@volgarden/application";
import {
  type CheckedSponsored,
  checkSponsored,
  type GardenConfig,
  type GardenRpc,
  resolveDestination,
  type SponsoredKind,
  validDestination,
} from "@volgarden/solana";
import { Duplicate, JoinPending, type ReserveRelay } from "./sponsor";

interface Chain {
  fresh(hash: Blockhash): Promise<bigint | false>;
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
  async send(kind: SponsoredKind, packet: string, reserve?: ReserveRelay) {
    const result = await checkSponsored(this.c, kind, packet, this.sponsor.address);
    if (!result.ok) throw new Refused(result.error);
    if (!(await this.chain.validate(result))) throw new Refused("account");
    const height = await this.chain.fresh(result.blockhash);
    if (height === false) throw new Refused("stale");
    const signed = await signTransaction([this.sponsor.keyPair], result.transaction);
    const id = getSignatureFromTransaction(signed);
    for (const [key, until] of this.recent) if (until <= Date.now()) this.recent.delete(key);
    if ((await this.chain.seen(id)) || this.recent.has(id)) throw new Duplicate();
    await reserve?.(id, !!result.recipient, height);
    if (this.recent.has(id)) throw new Duplicate();
    this.recent.set(id, Date.now() + 180000);
    await this.chain.send(getBase64EncodedWireTransaction(signed), id);
    return id;
  }
}

export { validDestination };

export function relayChain(c: GardenConfig, rpc: GardenRpc, store: PlayerStore): Chain {
  const options = () => ({ abortSignal: AbortSignal.timeout(8000) });
  const status = async (id: Signature) =>
    (await rpc.getSignatureStatuses([id], { searchTransactionHistory: true }).send(options()))
      .value[0];
  return {
    async fresh(hash) {
      if (!(await rpc.isBlockhashValid(hash, { commitment: "confirmed" }).send(options())).value)
        return false;
      // The signed wire omits expiry. A newer confirmed hash gives a conservative upper bound.
      return (await rpc.getLatestBlockhash({ commitment: "confirmed" }).send(options())).value
        .lastValidBlockHeight;
    },
    seen: async (id) => !!(await status(id)),
    async validate({ owner, destination, amount, recipient }) {
      const player = await store.locate(owner);
      if (player.where === "pending") throw new JoinPending("pending");
      if (player.where !== "base") return false;
      if (!destination) return true;
      if (!amount || player.player.balance < amount) return false;
      try {
        const resolved = await resolveDestination(c, rpc, recipient ?? destination);
        if (resolved.destination !== destination || resolved.existing !== (recipient === undefined))
          throw new Refused("destination");
      } catch (error) {
        if (error instanceof GameError && error.code === "destination")
          throw new Refused("destination");
        throw error;
      }
      return true;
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

        if (
          result?.confirmationStatus === "confirmed" ||
          result?.confirmationStatus === "finalized"
        ) {
          if (result.err) throw new Refused("failed");
          return;
        }
        await pause(450);
      }
      throw new JoinPending("pending");
    },
  };
}
