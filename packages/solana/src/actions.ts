import {
  AccountRole,
  type Address,
  address,
  type Instruction,
  type TransactionPartialSigner,
} from "@solana/kit";
import type { BeforeSend, GameActions, Pending } from "@volgarden/application";
import type { Side } from "@volgarden/domain";
import { fetchAccount, readMarket } from "./accounts";
import { crankAddress } from "./addresses";
import {
  ASSOCIATED_TOKEN_PROGRAM,
  type Clients,
  type GardenConfig,
  SYSTEM_PROGRAM,
  TOKEN_PROGRAM,
  tokenAccount,
} from "./config";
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
import { TransactionSender } from "./sender";

export interface Signers {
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

// SPL Associated Token Account CreateIdempotent. Include in the same transaction
// as withdrawal so a failed payment cannot leave a separate rent charge.
function createAta(payer: Address, ata: Address, owner: Address, mint: Address): Instruction {
  return {
    programAddress: ASSOCIATED_TOKEN_PROGRAM,
    data: new Uint8Array([1]),
    accounts: [
      { address: payer, role: AccountRole.WRITABLE_SIGNER },
      { address: ata, role: AccountRole.WRITABLE },
      ...[owner, mint, SYSTEM_PROGRAM, TOKEN_PROGRAM].map((address) => ({
        address,
        role: AccountRole.READONLY,
      })),
    ],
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
    const owner = address(id);
    const ix = await getJoinInstructionAsync(
      { ...(await this.delegation(owner)), owner },
      this.options,
    );
    await this.senders.base.send(this.sponsor, [ix]);
  }
  async rejoin(id: string) {
    const owner = this.owner(id);
    const ix = await getRejoinInstructionAsync(
      { ...(await this.delegation(owner.address)), owner },
      this.options,
    );
    await this.senders.base.send(this.sponsor, [ix]);
  }
  buy(owner: string, side: Side, amount: bigint, minOut: bigint) {
    return this.trade(owner, side, amount, minOut, true);
  }
  sell(owner: string, side: Side, shares: bigint, minOut: bigint) {
    return this.trade(owner, side, shares, minOut, false);
  }
  private async trade(id: string, side: Side, input: bigint, minOut: bigint, buy: boolean) {
    const owner = this.owner(id);
    const args = { owner, market: this.c.market, side: side === "storm" ? 0 : 1, minOut };
    const ix = buy
      ? await getBuyInstructionAsync({ ...args, amount: input }, this.options)
      : await getSellInstructionAsync({ ...args, shares: input }, this.options);
    const signature = await this.senders.rollup.send(owner, [ix]);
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
  async withdraw(id: string, to: string, amount: bigint, save: BeforeSend) {
    const owner = this.owner(id);
    const target = address(to);
    const { value } = await fetchAccount(this.clients.base, target);
    const existing = value?.owner === TOKEN_PROGRAM;
    const destination = existing ? target : await tokenAccount(target, this.c.mint);
    const ix = await getWithdrawInstructionAsync(
      { owner, market: this.c.market, amount, destination },
      this.options,
    );
    const instructions = existing
      ? [ix]
      : [createAta(this.sponsor.address, destination, target, this.c.mint), ix];
    await this.senders.base.send(this.sponsor, instructions, save);
  }
  status(layer: keyof Clients, tx: Pending) {
    return this.senders[layer].status(tx);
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
      if (context.slot - m.lastTickSlot <= 100n) return;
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
