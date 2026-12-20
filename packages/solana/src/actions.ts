import {
  type Address,
  address,
  getBase58Decoder,
  getBase64Encoder,
  getTransactionDecoder,
  type Instruction,
  type TransactionPartialSigner,
} from "@solana/kit";
import {
  type BeforeSend,
  type GameActions,
  type Pending,
  retryRead,
  type TradeGuard,
  type TxStatus,
} from "@volgarden/application";
import type { Side } from "@volgarden/domain";
import { fetchAccount, readMarket } from "./accounts";
import { crankAddress } from "./addresses";
import { type Clients, type GardenConfig, SYSTEM_PROGRAM } from "./config";
import { resolveDestination } from "./destination";
import { decodeEvents } from "./events";
import {
  findBufferPlayerPda,
  getBuyInstructionAsync,
  getCancelTickInstruction,
  getExitInstructionAsync,
  getHarvestInstruction,
  getJoinInstructionAsync,
  getRejoinInstructionAsync,
  getRingBellInstructionAsync,
  getScheduleTickInstruction,
  getSellInstructionAsync,
  getTickFallbackInstruction,
  getVoidSeasonInstruction,
  getWithdrawInstructionAsync,
} from "./generated";
import { readRpc, systemClock } from "./runtime";
import { TransactionSender } from "./sender";
import { buildRejoin, buildWithdraw, createAta, type Sponsorship } from "./sponsored";

export interface Signers {
  sponsored?: Sponsorship;
  beforeTrade?: BeforeSend;
  sponsor?: TransactionPartialSigner;
  admin?: TransactionPartialSigner;
  keeper?: TransactionPartialSigner;
  owners?: readonly TransactionPartialSigner[];
}
export function createSenders(clients: Clients) {
  return {
    base: new TransactionSender(clients.base, "base"),
    rollup: new TransactionSender(clients.rollup, "rollup"),
  };
}

export class SolanaGameActions implements GameActions {
  constructor(
    private readonly c: GardenConfig,
    private readonly clients: Clients,
    private readonly signers: Signers,
    readonly senders = createSenders(clients),
  ) {}
  private get options() {
    return { programAddress: this.c.program };
  }
  private owner(id: string) {
    const key = this.signers.owners?.find((key) => key.address === id);
    if (!key) throw Error("Owner signer required");
    return key;
  }
  private get sponsor() {
    if (!this.signers.sponsor) throw Error("Sponsor required");
    return this.signers.sponsor;
  }
  private get keeper() {
    const payer = this.signers.keeper ?? this.signers.admin ?? this.signers.owners?.[0];
    if (!payer) throw Error("Rollup payer required");
    return payer;
  }
  private get admin() {
    if (this.signers.admin?.address !== this.c.admin) throw Error("Admin signer required");
    return this.signers.admin;
  }
  private async delegation(owner: Address) {
    const player = await this.c.player(owner);
    const [bufferPlayer] = await findBufferPlayerPda({ player }, this.options);
    return {
      payer: this.sponsor,
      market: this.c.market,
      player,
      bufferPlayer,
      ownerProgram: this.c.program,
    };
  }
  async join(id: string) {
    await this.joinWithReceipt(id);
  }
  async joinWithReceipt(id: string, save?: BeforeSend) {
    const owner = address(id);
    const ix = await getJoinInstructionAsync(
      { ...(await this.delegation(owner)), owner },
      this.options,
    );
    return this.senders.base.send(this.sponsor, [ix], save);
  }
  async rejoin(id: string) {
    const owner = this.owner(id);
    const relay = this.signers.sponsored;
    if (relay) {
      const packet = await buildRejoin(
        this.c,
        owner,
        relay.sponsor,
        await this.senders.base.warm(),
      );
      await relay.send("rejoin", packet);
      return;
    }
    const ix = await getRejoinInstructionAsync(
      { ...(await this.delegation(owner.address)), owner },
      this.options,
    );
    await this.senders.base.send(this.sponsor, [ix]);
  }
  buy(owner: string, side: Side, amount: bigint, minOut: bigint, check?: TradeGuard) {
    return this.trade(owner, side, amount, minOut, true, check);
  }
  sell(owner: string, side: Side, shares: bigint, minOut: bigint, check?: TradeGuard) {
    return this.trade(owner, side, shares, minOut, false, check);
  }
  private async trade(
    id: string,
    side: Side,
    input: bigint,
    minOut: bigint,
    buy: boolean,
    check?: TradeGuard,
  ) {
    const owner = this.owner(id);
    const args = { owner, market: this.c.market, side: side === "storm" ? 0 : 1, minOut };
    const ix = buy
      ? await getBuyInstructionAsync({ ...args, amount: input }, this.options)
      : await getSellInstructionAsync({ ...args, shares: input }, this.options);
    const signature = await this.senders.rollup.send(
      owner,
      [ix],
      this.signers.beforeTrade,
      undefined,
      check,
    );
    const logs = await this.senders.rollup.logs(signature);
    for (const event of decodeEvents(logs, this.c.program)) {
      if (event.kind !== "Traded") continue;
      const t = event.data;
      if (
        t.market === this.c.market &&
        t.owner === id &&
        t.buy === buy &&
        t.side === args.side &&
        (buy ? t.amount : t.shares) === input
      ) {
        return { signature, out: buy ? t.shares : t.amount, fee: t.fee, seasonId: t.seasonId };
      }
    }
    throw Error(`Trade confirmed without a matching fill (${signature})`);
  }
  async harvest(owner: string) {
    const player = await this.c.player(address(owner));
    await this.senders.rollup.send(this.keeper, [
      getHarvestInstruction({ market: this.c.market, player }, this.options),
    ]);
  }
  async ringBell() {
    const payer = this.keeper;
    await this.senders.rollup.send(payer, [
      await getRingBellInstructionAsync({ payer, market: this.c.market }, this.options),
    ]);
  }
  async voidSeason() {
    await this.senders.rollup.send(this.keeper, [
      getVoidSeasonInstruction({ market: this.c.market }, this.options),
    ]);
  }
  async exit(id: string, save: BeforeSend) {
    const owner = this.owner(id);
    await this.senders.rollup.send(
      owner,
      [await getExitInstructionAsync({ owner, market: this.c.market }, this.options)],
      save,
    );
  }
  private destination(to: string) {
    return resolveDestination(
      this.c,
      this.clients.base,
      to,
      this.signers.sponsored?.sponsor ?? this.signers.sponsor?.address,
    );
  }
  async validateDestination(to: string) {
    await this.destination(to);
  }
  async withdraw(
    id: string,
    to: string,
    amount: bigint,
    save: BeforeSend,
    usedBlockhashes: readonly string[] = [],
  ) {
    const owner = this.owner(id);
    const { target, destination, existing } = await retryRead(systemClock, () =>
      this.destination(to),
    );
    const relay = this.signers.sponsored;
    if (relay) {
      const lifetime = await this.senders.base.withdrawalLifetime(usedBlockhashes);
      const packet = await buildWithdraw(
        this.c,
        owner,
        relay.sponsor,
        target,
        amount,
        lifetime,
        existing,
      );
      // The fee payer's signature only becomes known after the HTTP reply.
      // Journal the second signature first so a lost reply can be reconciled.
      const sig = getTransactionDecoder().decode(getBase64Encoder().encode(packet)).signatures[
        owner.address
      ];
      if (!sig) throw Error("Missing owner signature");
      const player = await this.c.player(owner.address);
      const { lastValidBlockHeight } = lifetime;
      await save({
        signature: `sponsored:${player}:${getBase58Decoder().decode(sig)}`,
        ...lifetime,
      });
      const signature = await relay.send("withdraw", packet);
      await save({ signature, lastValidBlockHeight });
      return;
    }

    const ix = await getWithdrawInstructionAsync(
      { owner, market: this.c.market, amount, destination },
      this.options,
    );
    const instructions = existing
      ? [ix]
      : [createAta(this.sponsor.address, destination, target, this.c.mint), ix];
    await this.senders.base.send(this.sponsor, instructions, save, usedBlockhashes);
  }
  status(layer: keyof Clients, tx: Pending, remainingMs?: number) {
    if (layer === "base" && tx.signature.startsWith("sponsored:"))
      return readRpc((signal) => this.sponsoredStatus(tx, signal), remainingMs);
    return this.senders[layer].status(tx, remainingMs);
  }
  private async sponsoredStatus(tx: Pending, abortSignal: AbortSignal): Promise<TxStatus> {
    const [, player, ownerSignature] = tx.signature.split(":");
    const { base } = this.clients;
    const options = { abortSignal };
    const rows = await base
      .getSignaturesForAddress(address(player), { commitment: "confirmed", limit: 8 })
      .send(options);
    for (const row of rows) {
      const entry = await base
        .getTransaction(row.signature, {
          commitment: "confirmed",
          encoding: "json",
          maxSupportedTransactionVersion: 1,
        })
        .send(options);
      if (entry?.transaction.signatures[1] === ownerSignature && entry.meta)
        return entry.meta.err ? "failed" : "confirmed";
    }
    // CashOut checks the original balance again before retrying an expired transfer.
    const height = await base.getBlockHeight({ commitment: "finalized" }).send(options);
    return height > tx.lastValidBlockHeight ? "expired" : "pending";
  }
  private fallback() {
    return getTickFallbackInstruction(
      { admin: this.admin, market: this.c.market, feed: this.c.feed },
      this.options,
    );
  }
  async tickFallback() {
    await this.senders.rollup.send(this.admin, [this.fallback()]);
  }
  async manageCrank(mode: "cancel" | "schedule" | "repair") {
    const { market } = this.c;
    const { context, value } = await fetchAccount(this.clients.rollup, market, "processed");
    const m = readMarket(this.c, value);
    if (m.delegated !== 1) throw Error("Market not delegated");
    const admin = this.admin;
    const active = m.crank !== SYSTEM_PROGRAM;
    if ((mode === "cancel" && !active) || (mode === "schedule" && active)) return;
    const instructions: Instruction[] = [];
    let sequence = m.crankSequence;
    if (mode === "repair" && active) {
      if (context.slot - m.lastTickSlot < 100n) return;
      // The program verifies silence again before cancel and replacement, atomically.
      instructions.push(this.fallback());
    }
    if (active) {
      instructions.push(getCancelTickInstruction({ admin, market, crank: m.crank }, this.options));
      sequence++;
    }
    if (mode !== "cancel") {
      const crank = await crankAddress(market, sequence);
      instructions.push(getScheduleTickInstruction({ admin, market, crank }, this.options));
    }
    return this.senders.rollup.send(admin, instructions);
  }
  async repairCrank() {
    await this.manageCrank("repair");
  }
}
