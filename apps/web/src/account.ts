import {
  CashOut,
  type CashRequest,
  type CashState,
  GameError,
  type Intent,
  JoinGame,
  type JoinStep,
  PlaceTrade,
  refusalMessage,
  retryRead,
} from "@volgarden/application";
import { hasPosition, type MarketView, MIN_TRADE, type PlayerView, PPM } from "@volgarden/domain";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { format, playerBalance, tradingEnded } from "./model";
import {
  type Device,
  Notice,
  type Problem,
  RetryNotice,
  type Session,
  type TransactionLink,
  type WithdrawalState,
} from "./session";

const progress: Record<JoinStep, string> = {
  checking: "Looking up your player…",
  joining: "Sponsor creating your player…",
  rejoining: "Moving your player to the rollup…",
  waiting: "Waiting for the rollup…",
  ready: "Ready",
};
export const stages: Record<CashState["stage"], string> = {
  harvest: "Collect payouts",
  exit: "Exit the rollup",
  waiting: "Wait for Solana",
  withdraw: "Send DEW",
  rejoin: "Return to the garden",
  done: "Complete",
};
const interruptions: Record<CashState["stage"], string> = {
  harvest: "We couldn't check your player and collect any settled payouts.",
  exit: "We couldn't confirm your exit from the rollup. Retry to check its status.",
  waiting: "Your player hasn't appeared on Solana yet. Try again in a moment.",
  withdraw: "Solana hasn't confirmed the payment. Retry to check the original transfer.",
  rejoin: "We couldn't confirm your return to the garden. Retrying won't send DEW again.",
  done: "Your payment is complete. Waiting for an updated balance.",
};

function describe(error: unknown, fallback: string): Problem {
  if (error instanceof RetryNotice)
    return { message: error.message, code: error.code, retryAt: error.retryAt };
  if (error instanceof GameError) {
    const { code, message } = error;
    return { code, message: message === code ? refusalMessage(code) : message };
  }
  return { message: error instanceof Notice ? error.message : fallback };
}

function retryPlayer(error: unknown, beforeSend = false): never {
  if (error instanceof GameError || error instanceof Notice) throw error;
  throw new RetryNotice(beforeSend ? "network" : "player", 3);
}

async function restorePlayer({ game, owner }: Device) {
  const at = await retryRead(game.clock, () => game.store.locate(owner)).catch(retryPlayer);
  if (at.where === "pending") throw new RetryNotice("player", 3);
  return at.where === "rollup" ? at.player : undefined;
}

async function confirmedPlayer({ game, owner }: Device) {
  try {
    return (await retryRead(game.clock, () => game.store.tradeState(owner))).player;
  } catch {
    throw new Notice("Transaction confirmed. Waiting for an updated balance.");
  }
}

async function finishWithdrawal(
  device: Device,
  request: CashRequest,
  resuming: boolean,
  update: (state: WithdrawalState) => void,
) {
  const { journal, game } = device;
  // Re-read under the browser lock. Another tab may already have finished.
  const saved: WithdrawalState | undefined = await journal.load();
  if (resuming && saved?.stage === "done") return saved;
  if (resuming && saved?.id !== request.id) {
    if (saved) update(saved);
    throw new Notice("Your withdrawal changed in another tab. Reload to see its status.");
  }
  if (saved && saved.stage !== "done" && saved.id !== request.id) {
    update(saved);
    throw new Notice("There's a withdrawal in progress. Finish it before starting another.");
  }
  let step = saved?.id === request.id ? saved : undefined;
  if (step) update(step);
  try {
    const operation = new CashOut(game, {
      load: () => saved,
      async save(state) {
        // CashOut clears pending on confirmation. Carry the payment reference
        // into the same durable record as rejoin/done, never the exit signature.
        const next: WithdrawalState = { ...state };
        if (state.stage === "rejoin" || state.stage === "done") {
          next.payment = step?.stage === "withdraw" ? step.pending?.signature : step?.payment;
        }
        await journal.save(next);
        step = next;
        // Hold the paid return on screen until the rollup balance arrives.
        if (next.stage !== "done") update(next);
      },
    });
    if (resuming) await operation.resume(request);
    else await operation.start(request);
    return step;
  } catch (error) {
    game.signal?.throwIfAborted();
    if (
      error instanceof RetryNotice &&
      saved?.stage === "rejoin" &&
      saved.problem?.retryAt !== undefined
    ) {
      // One scheduled retry has already failed. Keep the receipt and let the
      // player choose when to retry the return, including after a reload.
      const problem = { message: interruptions.rejoin };
      const paused = { ...saved, problem };
      await journal.save(paused);
      update(paused);
      throw new Notice(problem.message);
    }
    if (error instanceof GameError || error instanceof RetryNotice) {
      // Preserve the exact pending signature (if any) and the server's wait
      // across reloads. A definite refusal waits for the player's decision.
      if (step) {
        const paused = { ...step, problem: describe(error, error.message) };
        await journal.save(paused);
        update(paused);
      }
      throw error;
    }
    if (error instanceof Notice) throw error;
    if (error instanceof Error && error.message.startsWith("Balance changed"))
      throw new Notice("Your balance changed. Check the original payment before trying again.");
    if (step?.stage === "withdraw" && !step.pending)
      throw new Notice("We couldn't prepare the payment. Retry or return to the garden.");
    throw new Notice(interruptions[step?.stage ?? "harvest"]);
  }
}

const tolerance = PPM / 100n;

export function useAccount(
  session: Session | undefined,
  frozen: boolean,
  refresh?: () => Promise<void>,
  market?: MarketView,
) {
  const [device, setDevice] = useState<Device>();
  const [player, setPlayer] = useState<PlayerView>();
  const [finalPlayer, setFinalPlayer] = useState<PlayerView>();
  const closedSeason = useEffectEvent(() =>
    market && tradingEnded(market) ? market.seasonId : undefined,
  );
  const settled = market?.phase === "idle" ? market.seasonId : undefined;
  const [cash, setCash] = useState<WithdrawalState>();
  const [busy, setBusy] = useState("");
  const lock = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => lock.current?.abort(), [session]);
  const restoring = useRef(false);
  const [problem, setProblem] = useState<Problem>();
  const error = problem?.message ?? "";
  const retryAt = problem?.retryAt;
  const [receipt, setReceipt] = useState<{
    seasonId: bigint;
    text: string;
    before: PlayerView;
    plant: PlayerView;
  }>();
  const [last, setLast] = useState<TransactionLink>();
  const [lastTrade, setLastTrade] = useState<string>();
  const pending = !!cash && cash.stage !== "done";
  const ready = !!player && !pending;
  const { available, updating } =
    player && market
      ? playerBalance(market, player)
      : { available: player?.balance, updating: false };
  const depleted = player && !pending && !hasPosition(player) && player.balance < MIN_TRADE;
  useEffect(() => {
    let cancelled = false;
    setPlayer(undefined);
    setDevice(undefined);
    setFinalPlayer(undefined);
    setCash(undefined);
    setProblem(undefined);
    setReceipt(undefined);
    setLast(undefined);
    setLastTrade(undefined);
    if (!session || session.mode === "recorded") return;
    restoring.current = true;
    void session
      .device(false, setLast)
      .then(async (account) => {
        if (cancelled || !restoring.current || !account) return;
        const saved: WithdrawalState | undefined = await account.journal.load();
        if (cancelled || !restoring.current) return;
        setDevice(account);
        setCash(saved);
        if (saved && saved.stage !== "done") {
          setProblem(saved.problem);
          return;
        }
        const closed = closedSeason();
        const restored = await restorePlayer(account);
        if (!cancelled && restoring.current) {
          setPlayer(restored);
          if (restored?.seasonId === closed) setFinalPlayer(restored);
        }
      })
      .catch((error) => {
        if (!cancelled && restoring.current)
          setProblem(describe(error, "Could not restore your player. Press Play to retry."));
      });
    return () => {
      cancelled = true;
    };
  }, [session]);
  useEffect(() => {
    if (!device || !ready || frozen || busy) return;
    let done = false;
    let reading = false;
    const read = async () => {
      if (reading) return;
      reading = true;
      try {
        const fresh = await device.game.store.tradeState(device.owner);
        if (!done && !lock.current) {
          setPlayer(fresh.player);
          if (tradingEnded(fresh.market) && fresh.market.seasonId === fresh.player.seasonId)
            setFinalPlayer(fresh.player);
        }
      } catch {
        /* Leave the last confirmed player in place. */
      } finally {
        reading = false;
      }
    };
    // Harvest may reach the market subscription before the player poll.
    if (updating || settled !== undefined) void read();
    const timer = setInterval(read, 2100);
    return () => {
      done = true;
      clearInterval(timer);
    };
  }, [device, ready, frozen, busy, updating, settled]);

  async function run(label: string, job: (signal: AbortSignal) => Promise<void>, failure: string) {
    if (lock.current || frozen || !session || session.mode === "recorded") return;
    restoring.current = false;
    const task = new AbortController();
    lock.current = task;
    setProblem(undefined);
    setReceipt(undefined);
    setBusy(label);
    try {
      await job(task.signal);
      return true;
    } catch (e) {
      setProblem(describe(e, failure));
      return false;
    } finally {
      lock.current = null;
      setBusy("");
    }
  }
  const play = (restart = false) =>
    run(
      "Creating your browser key…",
      async (signal) => {
        let account = device;
        if (restart) {
          if (!device || !depleted) return;
          const current: WithdrawalState | undefined = await device.journal.load();
          if (current && current.stage !== "done") {
            setCash(current);
            setProblem(current.problem);
            return;
          }
          signal.throwIfAborted();
          account = await session?.device({ replace: device.owner }, setLast);
          if (!account) throw Error();
          setPlayer(undefined);
          setCash(undefined);
          setLast(undefined);
          setLastTrade(undefined);
        } else account ??= await session?.device(true, setLast);
        if (!account) throw Error();
        setDevice(account);
        const saved: WithdrawalState | undefined = await account.journal.load();
        if (saved && saved.stage !== "done") {
          setCash(saved);
          setProblem(saved.problem);
          return;
        }
        // A lost join reply can hide a successful send. Only look up the player
        // on this timer, even if the base RPC still reports a missing account.
        if (!restart && problem?.code === "player") {
          setBusy(progress.checking);
          setPlayer(await restorePlayer(account));
          return;
        }
        let checking = true;
        const p = await new JoinGame({ ...account.game, signal })
          .run(account.owner, (step) => {
            checking = step === "checking";
            setBusy(progress[step]);
          })
          .catch((error) => retryPlayer(error, checking));
        setPlayer(p);
      },
      "Could not confirm your player. Press Play to check again.",
    );

  const trade = (intent: Intent, season: bigint, displayedOut: bigint) =>
    run(
      "Confirming trade…",
      async (signal) => {
        if (!device || !ready || !session) return;
        const { game, owner } = device;
        const minOut = (displayedOut * (PPM - tolerance)) / PPM;
        const result = await new PlaceTrade({ ...game, signal }, session.time).run(
          owner,
          { ...intent, minOut },
          tolerance,
          (m) => (m.phase === "idle" ? m.seasonId + 1n : m.seasonId) === season,
        );
        if (!result.ok) {
          if ("fill" in result) {
            setLast({ signature: result.fill.signature, layer: "rollup" });
            setLastTrade(new Date().toLocaleTimeString("en-GB"));
            setPlayer(await confirmedPlayer(device).catch(() => player));
            throw new Notice(result.message);
          }
          if (result.error === "Slippage") {
            await refresh?.().catch(() => {
              // The subscription will supply the next quote if the read failed.
            });
            throw new Notice("The price moved. Check the new price.");
          }
          throw new Notice(result.message);
        }
        setLast({ signature: result.signature, layer: "rollup" });
        setLastTrade(new Date().toLocaleTimeString("en-GB"));
        // The confirmed fill can reach us before either player read. Use it
        // only for the garden, and only while the pre-trade player is current.
        const position =
          player.seasonId === season
            ? player
            : { ...player, seasonId: season, storm: 0n, calm: 0n };
        const delta = intent.kind === "sell" ? -intent.amount : result.out;
        setReceipt({
          seasonId: result.seasonId,
          before: player,
          plant: { ...position, [intent.side]: position[intent.side] + delta },
          text:
            intent.kind === "sell"
              ? `Sold for ${format(result.out)}\u00a0DEW`
              : `Bought ${format(result.out)}\u00a0${intent.side}\u00a0shares`,
        });
        setPlayer(await confirmedPlayer(device));
      },
      "Trade status uncertain. Check your position before retrying.",
    );

  const withdraw = (request: CashRequest, cancel = false) =>
    run(
      "Checking withdrawal…",
      async (signal) => {
        if (!device || !session) return;
        const { owner } = device;
        const game = { ...device.game, signal };
        if (!pending) {
          if (!device.validAddress(request.destination))
            throw new Notice("Enter a valid Solana address.");
          if (available === undefined || request.amount <= 0n || request.amount > available)
            throw new Notice("Enter an amount within your balance, up to six decimal places.");
        }
        const resume = async () => {
          signal.throwIfAborted();
          const cancelAndReturn = async () => {
            const cancelled = await new CashOut(game, device.journal).cancel(request.id);
            setPlayer(undefined);
            setCash(cancelled);
            setBusy("Returning to the garden…");
            setPlayer(await new JoinGame(game).run(owner).catch(retryPlayer));
          };
          if (cancel) return cancelAndReturn();
          let completed: WithdrawalState | undefined;
          try {
            completed = await finishWithdrawal({ ...device, game }, request, pending, (state) => {
              setCash(state);
              setBusy(`${stages[state.stage]}…`);
            });
          } catch (error) {
            if (error instanceof GameError && error.code === "capacity") await cancelAndReturn();
            throw error;
          }
          if (completed?.cancelled) {
            setCash(completed);
            setPlayer(undefined);
            setPlayer(await new JoinGame(game).run(owner).catch(retryPlayer));
            return;
          }
          try {
            setPlayer(await confirmedPlayer(device));
          } finally {
            setCash(completed);
          }
        };
        if (navigator.locks)
          await navigator.locks.request(`volgarden:${session.market}${owner}`, resume);
        else await resume();
      },
      "Couldn't read the saved withdrawal. Check your browser storage and try again.",
    );
  const resume = useEffectEvent(() => {
    if (pending && cash) void withdraw(cash);
    else void play();
  });
  useEffect(() => {
    if (!device || !session || frozen || busy) return;
    if (retryAt !== undefined) {
      const timer = setTimeout(resume, Math.max(0, retryAt - Date.now()));
      return () => clearTimeout(timer);
    }
    if (pending && !error) resume();
  }, [pending, device, session, frozen, busy, error, retryAt]);
  return {
    device,
    player,
    finalPlayer,
    ready,
    busy,
    error,
    retrying: retryAt !== undefined,
    refusal: problem?.code,
    cash,
    pending,
    updating,
    available,
    play: () => play(),
    restart: depleted ? () => play(true) : undefined,
    trade,
    withdraw,
    receipt,
    last,
    lastTrade,
  };
}
export type Account = ReturnType<typeof useAccount>;
