import {
  hasPosition,
  MAX_U64,
  type MarketView,
  type PlayerView,
  PPM,
  phaseAt,
  quoteBuy,
  quoteSell,
  type Side,
} from "@volgarden/domain";
import { ChainTime, type Clock, type Game, GameError, type Pending } from "./ports";

// Only retry reads. A send can succeed even when its reply is lost.
export async function retryRead<T>(clock: Clock, read: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      // Respect a retry time already supplied by the service.
      if (
        error instanceof GameError ||
        (error instanceof Error && "retryAt" in error) ||
        attempt === 2
      )
        throw error;
      await clock.sleep(250);
    }
  }
}

export async function waitFor<T>(
  clock: Clock,
  read: (remainingMs: number) => Promise<T | undefined>,
  {
    deadline = clock.nowMs() + 60000,
    interval = 500,
    signal,
  }: {
    deadline?: number;
    interval?: number;
    signal?: Game["signal"];
  } = {},
): Promise<T> {
  let lastFailure: unknown;
  for (;;) {
    signal?.throwIfAborted();
    const budget = deadline - clock.nowMs();
    if (budget <= 0) break;
    try {
      const value = await read(budget);
      if (value !== undefined && clock.nowMs() <= deadline) return value;
    } catch (error) {
      if (error instanceof GameError) throw error;
      lastFailure = error;
    }
    const remaining = deadline - clock.nowMs();
    if (remaining > 0) await clock.sleep(Math.min(interval, remaining));
  }
  throw lastFailure ?? Error("Confirmation timed out. Resume to check again.");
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
    const { store, actions, clock, signal } = this.game;
    signal?.throwIfAborted();
    progress("checking");
    const location = await retryRead(clock, () => store.locate(owner));
    signal?.throwIfAborted();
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
        : await waitFor(
            clock,
            async (remaining) => {
              const p = await store.locate(owner, remaining);
              return p.where === "rollup" ? p.player : undefined;
            },
            { signal },
          );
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
  OrderExpired: "Order expired. Check the price and try again.",
  MarketUnavailable: "Couldn’t check the market. Order not sent.",
  SeasonChanged: "The season changed. Check the new price.",
};
export function refusalMessage(code: string) {
  return Object.hasOwn(messages, code) ? messages[code] : "This trade isn't available right now.";
}
function refused(error: string) {
  return { ok: false as const, error, message: refusalMessage(error) };
}
export interface Intent {
  minOut?: bigint;
  kind: "buy" | "sell";
  side: Side;
  amount: bigint;
}

export class PlaceTrade {
  constructor(
    private readonly game: Game,
    private readonly time = new ChainTime(),
  ) {}
  async run(
    owner: string,
    intent: Intent,
    slippagePpm: bigint,
    canTrade?: (fresh: MarketView) => boolean,
  ) {
    if (slippagePpm < 0n || slippagePpm > PPM) return refused("InvalidSlippage");
    const { store, clock, actions } = this.game;
    const { kind, amount, side } = intent;
    const clicked = clock.nowMs();
    const checkTime = () => {
      this.game.signal?.throwIfAborted();
      const elapsed = clock.nowMs() - clicked;
      if (elapsed < 0 || elapsed > 5000) throw new GameError("OrderExpired");
    };
    try {
      const { market, player } = await retryRead(clock, () => store.tradeState(owner));
      checkTime();
      if (canTrade && !canTrade(market)) return refused("SeasonChanged");
      const quote = (kind === "buy" ? quoteBuy : quoteSell)(
        market,
        player,
        this.time.now(market, clock),
        side,
        amount,
      );
      if (!quote.ok) return refused(quote.error);
      const minOut = intent.minOut ?? (quote.out * (PPM - slippagePpm)) / PPM;
      if (minOut < 0n) return refused("InvalidSlippage");
      if (quote.out < minOut)
        return { ...refused("Slippage"), message: "The price moved. Check the new price." };
      const check = async () => {
        checkTime();
        const { market: fresh } = await store.tradeState(owner).catch(() => {
          checkTime();
          throw new GameError("MarketUnavailable");
        });
        checkTime();
        const season = fresh.phase === "idle" ? fresh.seasonId + 1n : fresh.seasonId;
        if (season !== quote.seasonId || (canTrade && !canTrade(fresh)))
          throw new GameError("SeasonChanged");
        const { phase } = phaseAt(fresh, this.time.now(fresh, clock));
        if (phase !== "trading" && !(kind === "buy" && phase === "idle"))
          throw new GameError("TradingClosed");
      };
      const fill = await actions[kind](owner, side, amount, minOut, check);
      if (fill.seasonId !== quote.seasonId)
        return {
          ok: false as const,
          error: "UnexpectedSeason",
          message: `${kind === "buy" ? "Buy" : "Sale"} confirmed in season ${fill.seasonId}, quoted for ${quote.seasonId}.`,
          fill,
        };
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
  completedIds?: readonly string[];
  usedBlockhashes?: readonly string[];
  cancelled?: boolean;
}
// Persist each state before resolving save. Use one journal per owner and market.
export interface CashJournal {
  load(): CashState | undefined | Promise<CashState | undefined>;
  save(state: CashState): void | Promise<void>;
}
export function canCancelCash(state: CashState) {
  return !state.pending && state.stage !== "done" && state.stage !== "rejoin";
}

export class CashOut {
  private busy = false;
  constructor(
    private readonly game: Game,
    private readonly journal: CashJournal,
  ) {}
  // Legacy callers may pass a loaded state to run. New callers should choose explicitly.
  run(request: CashRequest) {
    return this.execute(request, "stage" in request ? "resume" : "auto");
  }
  start(request: CashRequest) {
    return this.execute(request, "start");
  }
  resume(request: CashRequest) {
    return this.execute(request, "resume");
  }
  cancel(id: string) {
    return this.exclusive(async () => {
      const saved = await this.journal.load();
      this.game.signal?.throwIfAborted();
      if (!saved || saved.id !== id || !canCancelCash(saved))
        throw Error("Cannot cancel this withdrawal");
      const state: CashState = {
        ...saved,
        stage: "done",
        cancelled: true,
        completedIds: [...(saved.completedIds ?? []), id],
      };
      await this.journal.save(state);
      return state;
    });
  }
  private async exclusive(task: () => Promise<CashState>) {
    if (this.busy) throw Error("Cash out in progress");
    this.busy = true;
    try {
      return await task();
    } finally {
      this.busy = false;
    }
  }
  private execute(request: CashRequest, mode: "start" | "resume" | "auto") {
    return this.exclusive(() => this.advance(request, mode));
  }
  private async advance(request: CashRequest, mode: "start" | "resume" | "auto") {
    const { owner, destination, amount, rejoin, id } = request;
    if (!id || amount <= 0n || amount > MAX_U64 || !destination) throw Error("Invalid withdrawal");
    const { clock, store, actions, signal } = this.game;
    const saved = await this.journal.load();
    const outstanding = saved && saved.stage !== "done" ? saved : undefined;
    if (mode === "resume" && outstanding?.id !== id)
      throw Error("Withdrawal is no longer outstanding");
    if (outstanding && (mode === "start" || outstanding.id !== id))
      throw Error("Resume the original withdrawal first");
    if (
      saved?.id === id &&
      (saved.owner !== owner ||
        saved.destination !== destination ||
        saved.amount !== amount ||
        saved.rejoin !== rejoin)
    )
      throw Error("Resume the original withdrawal first");
    if (mode === "auto" && saved?.id === id && saved.stage === "done") return saved;
    // Upgrade old single-request journals on the next save. History and the
    // current request are replaced in one atomic storage write under the tab lock.
    const completed = new Set(saved?.completedIds);
    if (saved?.stage === "done") completed.add(saved.id);
    if (completed.has(id)) throw Error("Withdrawal already completed");
    const hashes = new Set(saved?.usedBlockhashes);
    const fields = { owner, destination, amount, rejoin, id };
    let state: CashState = outstanding ?? { ...fields, stage: "harvest" };
    const save = async (
      stage: CashState["stage"],
      pending?: Pending,
      balanceBeforeSend?: bigint,
    ) => {
      // Leaving a session must not advance a submitted transaction past its
      // durable signature. The next session reconciles it through status().
      signal?.throwIfAborted();
      if (stage === "done") completed.add(id);
      if (stage === "withdraw" && pending?.blockhash) hashes.add(pending.blockhash);
      state = {
        ...fields,
        stage,
        pending,
        balanceBeforeSend,
        completedIds: [...completed],
        usedBlockhashes: [...hashes],
      };
      await this.journal.save(state);
      signal?.throwIfAborted();
    };
    const afterPayment = rejoin ? "rejoin" : "done";
    // Save a signature before broadcasting. An interrupted send is ambiguous until
    // confirmation, explicit failure, or expiry of that exact blockhash.
    if (state.pending) {
      const tx = state.pending;
      const layer = state.stage === "exit" ? "rollup" : "base";
      const status = await waitFor(
        clock,
        async (remaining) => {
          const status = await actions.status(layer, tx, remaining);
          return status === "pending" ? undefined : status;
        },
        { signal },
      );
      if (status === "confirmed") await save(layer === "rollup" ? "waiting" : afterPayment);
      else {
        if (status === "expired" && layer === "base") {
          // A pruned signature history cannot prove that a transfer failed.
          const current = await retryRead(clock, () => store.locate(owner));
          if (current.where !== "base" || current.player.balance !== state.balanceBeforeSend) {
            throw Error("Balance changed. Check the original payment before trying again.");
          }
        }
        await save(state.stage);
      }
    }
    if (state.stage === "harvest" || state.stage === "exit") {
      await save("harvest");
      const locate = () =>
        waitFor(
          clock,
          async (remaining) => {
            const location = await store.locate(owner, remaining);
            return location.where === "pending" ? undefined : location;
          },
          { signal },
        );
      let location = await locate();
      signal?.throwIfAborted();
      if (location.where === "rollup" && hasPosition(location.player)) {
        await actions.harvest(owner);
        location = await locate();
      }
      if (location.where === "missing") throw Error("Player not found");
      if (location.where === "rollup") {
        try {
          await retryRead(clock, async () => actions.validateDestination?.(destination));
        } catch (error) {
          if (error instanceof GameError || (error instanceof Error && "retryAt" in error))
            throw error;
          throw new GameError(
            "DestinationUnavailable",
            "We couldn't check the destination. Try again or return to the garden.",
          );
        }
        if (location.player.balance < amount) throw new GameError("InsufficientBalance");
        await save("exit");
        signal?.throwIfAborted();
        await actions.exit(owner, (tx) => save("exit", tx));
      }
      await save("waiting");
    }
    if (state.stage === "waiting" || state.stage === "withdraw") {
      const p = await waitFor(
        clock,
        async (remaining) => {
          const location = await store.locate(owner, remaining);
          return location.where === "base" ? location.player : undefined;
        },
        { signal },
      );
      if (p.balance < amount) throw new GameError("InsufficientBalance");
      await save("withdraw");
      signal?.throwIfAborted();
      try {
        await actions.withdraw(
          owner,
          destination,
          amount,
          (tx) => save("withdraw", tx, p.balance),
          [...hashes],
        );
      } catch (error) {
        // Only explicit pre-broadcast refusals can discard a prepared signature.
        if (
          error instanceof GameError &&
          ["destination", "limit", "invalid", "sponsor"].includes(error.code)
        )
          await save("withdraw");
        throw error;
      }
      await save(afterPayment);
    }
    if (state.stage === "rejoin") {
      await new JoinGame(this.game).run(owner);
      await save("done");
    }
    return state;
  }
}
