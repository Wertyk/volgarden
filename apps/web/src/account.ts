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
} from "@volgarden/application";
import type { PlayerView } from "@volgarden/domain";
import { useEffect, useRef, useState } from "react";
import { format } from "./model";
import { type Device, Notice, type Session, type TransactionLink } from "./session";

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

export function useAccount(session: Session | undefined, frozen: boolean) {
  const [device, setDevice] = useState<Device>();
  const [player, setPlayer] = useState<PlayerView>();
  const [cash, setCash] = useState<CashState>();
  const [busy, setBusy] = useState("");
  const lock = useRef(false);
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState("");
  const [last, setLast] = useState<TransactionLink>();
  const [lastTrade, setLastTrade] = useState<string>();
  const pending = !!cash && cash.stage !== "done";
  const ready = !!player && !pending;
  useEffect(() => {
    let cancelled = false;
    setPlayer(undefined);
    setDevice(undefined);
    setCash(undefined);
    setError("");
    setReceipt("");
    setLast(undefined);
    setLastTrade(undefined);
    if (!session || session.mode === "recorded") return;
    void session
      .device(false, setLast)
      .then(async (account) => {
        if (cancelled || !account) return;
        const saved = await account.journal.load();
        if (cancelled) return;
        setDevice(account);
        setCash(saved);
        if (saved && saved.stage !== "done") return;
        const at = await account.game.store.locate(account.owner);
        if (!cancelled && at.where === "rollup" && !lock.current) setPlayer(at.player);
      })
      .catch(() => {
        if (!cancelled) setError("Could not restore your player. Press Play to retry.");
      });
    return () => {
      cancelled = true;
    };
  }, [session]);
  useEffect(() => {
    if (!device || !ready || frozen || busy) return;
    let done = false;
    let reading = false;
    const timer = setInterval(async () => {
      if (reading) return;
      reading = true;
      try {
        const fresh = await device.game.store.tradeState(device.owner);
        if (!done && !lock.current) setPlayer(fresh.player);
      } catch {
        /* Leave the last confirmed player in place. */
      } finally {
        reading = false;
      }
    }, 2100);
    return () => {
      done = true;
      clearInterval(timer);
    };
  }, [device, ready, frozen, busy]);

  async function run(label: string, job: () => Promise<void>, failure: string) {
    if (lock.current || frozen || session?.mode === "recorded") return;
    lock.current = true;
    setError("");
    setReceipt("");
    setBusy(label);
    try {
      await job();
    } catch (e) {
      setError(
        e instanceof Notice ? e.message : e instanceof GameError ? refusalMessage(e.code) : failure,
      );
    } finally {
      lock.current = false;
      setBusy("");
    }
  }
  const play = () =>
    run(
      "Creating your browser key…",
      async () => {
        const account = device ?? (await session?.device(true, setLast));
        if (!account) throw Error();
        setDevice(account);
        const saved = await account.journal.load();
        if (saved && saved.stage !== "done") {
          setCash(saved);
          return;
        }
        const p = await new JoinGame(account.game).run(account.owner, (step) =>
          setBusy(progress[step]),
        );
        setPlayer(p);
      },
      "Could not confirm your player. Press Play to check again.",
    );

  const trade = (intent: Intent, season: bigint) =>
    run(
      "Confirming trade…",
      async () => {
        if (!device || !ready) return;
        const { game, owner } = device;
        const result = await new PlaceTrade(game).run(
          owner,
          intent,
          10000n,
          (m) => (m.phase === "idle" ? m.seasonId + 1n : m.seasonId) === season,
        );
        if (!result.ok) throw new Notice(result.message);
        setLast({ signature: result.signature, layer: "rollup" });
        setLastTrade(new Date().toLocaleTimeString("en-GB"));
        setReceipt(
          intent.kind === "sell"
            ? `Sold for ${format(result.out)} DEW`
            : `Bought ${format(result.out)} ${intent.side} shares`,
        );
        try {
          setPlayer((await game.store.tradeState(owner)).player);
        } catch {
          throw new Notice("Transaction confirmed. Waiting for an updated balance.");
        }
      },
      "Trade status uncertain. Check your position before retrying.",
    );

  const withdraw = (request: CashRequest) =>
    run(
      "Checking withdrawal…",
      async () => {
        if (!device || !session) return;
        const { game, owner, journal } = device;
        if (!device.validAddress(request.destination))
          throw new Notice("Enter a valid Solana address.");
        if (!pending && (!player || request.amount <= 0n || request.amount > player.balance))
          throw new Notice("Enter an amount within your balance, up to six decimal places.");
        const resume = async () => {
          const state = await new CashOut(game, {
            load: () => journal.load(),
            async save(state) {
              await journal.save(state);
              setCash(state);
              setBusy(`${stages[state.stage]}…`);
            },
          }).run(request);
          setCash(state);
          try {
            setPlayer((await game.store.tradeState(owner)).player);
          } catch {
            throw new Notice("Transaction confirmed. Waiting for an updated balance.");
          }
        };
        if (navigator.locks)
          await navigator.locks.request(`volgarden:${session.market}${owner}`, resume);
        else await resume();
      },
      "Withdrawal interrupted. Resume to check the original payment before sending again.",
    );
  return {
    device,
    player,
    ready,
    busy,
    error,
    cash,
    pending,
    play,
    trade,
    withdraw,
    receipt,
    last,
    lastTrade,
  };
}
export type Account = ReturnType<typeof useAccount>;
