import { AsyncLocalStorage } from "node:async_hooks";
import type {
  Fill,
  GameActions,
  Log as GardenLog,
  PlayerStore,
  RunGarden,
  Snapshot,
} from "@volgarden/application";
import { TransactionSender } from "@volgarden/solana";
import { failure, type Log } from "./log";

type Action = "ring" | "void" | "harvest" | "repair" | "trade";
interface Step {
  seasonId: bigint;
  positions?: Map<string, bigint>;
  signature?: string;
  reported?: boolean;
}

// A new snapshot can arrive while a different season's RPC call is still in flight.
const current = new AsyncLocalStorage<Step>();

export class RollupSender extends TransactionSender {
  override send(
    ...[payer, instructions, save, hashes, checkTrade]: Parameters<TransactionSender["send"]>
  ) {
    const step = current.getStore();
    return super.send(
      payer,
      instructions,
      async (tx) => {
        await save?.(tx);
        if (step) step.signature = tx.signature;
      },
      hashes,
      checkTrade,
    );
  }
}

export function logGarden(actions: GameActions, store: PlayerStore, log: Log) {
  // Capture errors at the port boundary before the keeper aggregates harvest
  // failures or the bots turn a transport error into a skipped trade.
  async function attempt<T>(action: Action, run: () => Promise<T>, owner?: string) {
    const step = current.getStore();
    if (!step) return run();
    const season = owner ? (step.positions?.get(owner) ?? step.seasonId) : step.seasonId;
    step.signature = undefined;
    try {
      const value = await run();
      if (action !== "trade" && step.signature) {
        log({
          event: action === "repair" ? "crank_repaired" : "transaction_confirmed",
          action,
          season_id: String(season),
          signature: step.signature,
        });
      }
      return value;
    } catch (error) {
      step.reported = true;
      const event = action === "trade" ? "bot_deferred" : "keeper_retry";
      log(failure(event, action, season, error, step.signature));
      throw error;
    }
  }
  async function trade(run: () => Promise<Fill>) {
    // The first buy opens the season recorded in its fill.
    const fill = await attempt("trade", run);
    log({
      event: "transaction_confirmed",
      action: "trade",
      season_id: String(fill.seasonId),
      signature: fill.signature,
    });
    return fill;
  }
  const observed: GameActions = {
    ringBell: () => attempt("ring", () => actions.ringBell()),
    voidSeason: () => attempt("void", () => actions.voidSeason()),
    harvest: (owner) => attempt("harvest", () => actions.harvest(owner), owner),
    repairCrank: () => attempt("repair", () => actions.repairCrank()),
    buy: (...args) => trade(() => actions.buy(...args)),
    sell: (...args) => trade(() => actions.sell(...args)),
    join: actions.join.bind(actions),
    rejoin: actions.rejoin.bind(actions),
    withdraw: actions.withdraw.bind(actions),
    exit: actions.exit.bind(actions),
    status: actions.status.bind(actions),
    tickFallback: actions.tickFallback.bind(actions),
  };
  const reads: PlayerStore = {
    locate: (owner) => store.locate(owner),
    leaderboard: () => attempt("trade", () => store.leaderboard()),
    tradeState: (owner) => attempt("trade", () => store.tradeState(owner)),
    async openPositions() {
      const players = await attempt("harvest", () => store.openPositions());
      const step = current.getStore();
      if (step) step.positions = new Map(players.map((p) => [p.owner, p.seasonId]));
      return players;
    },
  };
  const warnings: GardenLog = {
    warn(_, context) {
      const step = current.getStore();
      if (step?.reported) return;
      if (context && "action" in context) {
        log(
          failure("bot_deferred", context.action, context.seasonId, context.error, step?.signature),
        );
      } else {
        log(failure("step_failed", "step", step?.seasonId, context?.error));
      }
    },
  };
  return {
    actions: observed,
    store: reads,
    log: warnings,
    step: (garden: RunGarden, snapshot: Snapshot) =>
      current.run({ seasonId: snapshot.market.seasonId }, () => garden.step(snapshot)),
  };
}
