import {
  hasPosition,
  MAX_U64,
  type MarketView,
  type PlayerView,
  PPM,
  quoteBuy,
  quoteSell,
  type Side,
} from "@volgarden/domain";
import { type Clock, type Game, GameError, type Pending, seconds } from "./ports";

async function waitFor<T>(clock: Clock, read: () => Promise<T | undefined>): Promise<T> {
  const deadline = clock.nowMs() + 60000;
  do {
    const value = await read();
    if (value !== undefined) return value;
    await clock.sleep(500);
  } while (clock.nowMs() < deadline);
  throw Error("Confirmation timed out. Resume to check again.");
}

export type JoinStep = "checking" | "joining" | "rejoining" | "waiting" | "ready";
export class JoinGame {
  private readonly active = new Map<string, Promise<PlayerView>>();
  constructor(private readonly game: Game) {}
  run(owner: string, progress: (step: JoinStep) => void = () => {}) {
    const current = this.active.get(owner);
    if (current) return current;
    const task = this.join(owner, progress).finally(() => this.active.delete(owner));
    this.active.set(owner, task);
    return task;
  }
  private async join(owner: string, progress: (step: JoinStep) => void) {
    const { store, actions, clock } = this.game;
    progress("checking");
    const location = await store.locate(owner);
    if (location.where === "missing") {
      progress("joining");
      await actions.join(owner);
    } else if (location.where === "base") {
      progress("rejoining");
      await actions.rejoin(owner);
    }
    if (location.where !== "rollup") progress("waiting");
    const player =
      location.where === "rollup"
        ? location.player
        : await waitFor(clock, async () => {
            const p = await store.locate(owner);
            return p.where === "rollup" ? p.player : undefined;
          });
    progress("ready");
    return player;
  }
}

const messages: Record<string, string> = {
  TradingClosed: "Trading has closed for this season.",
  Slippage: "The price changed too much. Check the new price.",
  InsufficientBalance: "You need more DEW.",
  InsufficientShares: "You don't have enough shares on that side.",
  NoPosition: "You have no shares to sell.",
  WrongSeason: "These shares belong to an earlier season.",
  WarmingUp: "The market is still warming up.",
  NoPrice: "Waiting for a fresh price.",
  StalePrice: "Waiting for a fresh price.",
  SlotOccupied: "The previous season is still settling.",
  ResultMissing: "Your last season hasn't settled yet.",
  SeedTooSmall: "The pool needs more DEW to open.",
  ZeroAmount: "Enter an amount above zero.",
  TradeTooSmall: "Trade at least 0.01 DEW before fees.",
  FeeConsumesTrade: "The fee would use the whole trade.",
  Overflow: "This trade is too large.",
  InvalidSlippage: "Choose a price tolerance from 0% to 100%.",
  SeasonChanged: "The season changed. Check the new price.",
};
export function refusalMessage(code: string) {
  return Object.hasOwn(messages, code) ? messages[code] : "This trade isn't available right now.";
}
function refused(error: string) {
  return { ok: false as const, error, message: refusalMessage(error) };
}
export interface Intent {
  kind: "buy" | "sell";
  side: Side;
  amount: bigint;
}

export class PlaceTrade {
  constructor(private readonly game: Game) {}
  async run(
    owner: string,
    intent: Intent,
    slippagePpm: bigint,
    canTrade?: (fresh: MarketView) => boolean,
  ) {
    if (slippagePpm < 0n || slippagePpm > PPM) return refused("InvalidSlippage");
    const { store, clock, actions } = this.game;
    const { kind, amount, side } = intent;
    try {
      const { market, player } = await store.tradeState(owner);
      if (canTrade && !canTrade(market)) return refused("SeasonChanged");
      const quote = (kind === "buy" ? quoteBuy : quoteSell)(
        market,
        player,
        seconds(clock),
        side,
        amount,
      );
      if (!quote.ok) return refused(quote.error);
      const minOut = (quote.out * (PPM - slippagePpm)) / PPM;
      const fill = await actions[kind](owner, side, amount, minOut);
      return { ok: true as const, ...fill, minOut, quote };
    } catch (error) {
      if (error instanceof GameError) return refused(error.code);
      // Transport failures may have landed. Never describe these as refusals.
      throw error;
    }
  }
}

export interface CashRequest {
  id: string;
  owner: string;
  destination: string;
  amount: bigint;
  rejoin: boolean;
}
export interface CashState extends CashRequest {
  stage: "harvest" | "exit" | "waiting" | "withdraw" | "rejoin" | "done";
  pending?: Pending;
  balanceBeforeSend?: bigint;
}
// Persist each state before resolving save. Use one journal per owner and market.
export interface CashJournal {
  load(): CashState | undefined | Promise<CashState | undefined>;
  save(state: CashState): void | Promise<void>;
}
export class CashOut {
  private busy = false;
  constructor(
    private readonly game: Game,
    private readonly journal: CashJournal,
  ) {}
  async run(request: CashRequest) {
    if (this.busy) throw Error("Cash out in progress");
    this.busy = true;
    try {
      return await this.resume(request);
    } finally {
      this.busy = false;
    }
  }
  private async resume(request: CashRequest) {
    const { owner, destination, amount, rejoin, id } = request;
    if (!id || amount <= 0n || amount > MAX_U64 || !destination) throw Error("Invalid withdrawal");
    const { clock, store, actions } = this.game;
    const saved = await this.journal.load();
    if (
      saved &&
      (saved.stage !== "done" || saved.id === id) &&
      (saved.id !== id ||
        saved.owner !== owner ||
        saved.destination !== destination ||
        saved.amount !== amount ||
        saved.rejoin !== rejoin)
    )
      throw Error("Resume the original withdrawal first");
    let state: CashState = saved?.id === id ? saved : { ...request, stage: "harvest" };
    const save = async (
      stage: CashState["stage"],
      pending?: Pending,
      balanceBeforeSend?: bigint,
    ) => {
      state = { ...request, stage, pending, balanceBeforeSend };
      await this.journal.save(state);
    };
    if (state.stage === "done") return state;
    const afterPayment = rejoin ? "rejoin" : "done";
    // Save a signature before broadcasting. An interrupted send is ambiguous until
    // confirmation, explicit failure, or expiry of that exact blockhash.
    if (state.pending) {
      const tx = state.pending;
      const layer = state.stage === "exit" ? "rollup" : "base";
      const status = await waitFor(clock, async () => {
        const status = await actions.status(layer, tx);
        return status === "pending" ? undefined : status;
      });
      if (status === "confirmed") await save(layer === "rollup" ? "waiting" : afterPayment);
      else {
        if (status === "expired" && layer === "base") {
          // A pruned signature history cannot prove that a transfer failed.
          const current = await store.locate(owner);
          if (current.where !== "base" || current.player.balance !== state.balanceBeforeSend) {
            throw Error("Balance changed. Check the original payment before trying again.");
          }
        }
        await save(state.stage);
      }
    }
    if (state.stage === "harvest" || state.stage === "exit") {
      await save("harvest");
      let location = await store.locate(owner);
      if (location.where === "missing") throw Error("Player not found");
      if (location.where === "rollup" && hasPosition(location.player)) {
        await actions.harvest(owner);
        location = await store.locate(owner);
      }
      if (location.where === "rollup") {
        if (location.player.balance < amount) throw new GameError("InsufficientBalance");
        await save("exit");
        await actions.exit(owner, (tx) => save("exit", tx));
      }
      await save("waiting");
    }
    if (state.stage === "waiting" || state.stage === "withdraw") {
      const p = await waitFor(clock, async () => {
        const location = await store.locate(owner);
        return location.where === "base" ? location.player : undefined;
      });
      if (p.balance < amount) throw new GameError("InsufficientBalance");
      await save("withdraw");
      await actions.withdraw(owner, destination, amount, (tx) => save("withdraw", tx, p.balance));
      await save(afterPayment);
    }
    if (state.stage === "rejoin") {
      await new JoinGame(this.game).run(owner);
      await save("done");
    }
    return state;
  }
}
