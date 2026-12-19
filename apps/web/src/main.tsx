import { lazy, Suspense, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { useAccount } from "./account";
import { Sky, Speaker, Sprig } from "./etchings";
import { useBell, useFeed } from "./feed";
import { explorer, Garden, Payout, Scale, Trace, useStrike } from "./instruments";
import { dismiss, format, type Hint, hints, plate } from "./model";
import { preference, remember, useSound } from "./sound";
import { Rankings, Trade, Withdrawal } from "./trading";
import "./style.css";

const foregroundTitle = document.title;
function useTabTitle(state: string) {
  useEffect(() => {
    const update = () => {
      document.title = document.hidden ? `${state} · VolGarden` : foregroundTitle;
    };
    update();
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, [state]);
}

function reveal(id: string) {
  const section = document.getElementById(id);
  if (section instanceof HTMLDetailsElement) {
    section.open = true;
    section.scrollIntoView({ block: "start" });
  }
}
const ProofPage = lazy(() => import("./proof"));

export function App() {
  if (location.pathname === "/proof" || location.pathname === "/proof/") {
    return (
      <Suspense fallback={<p>Opening season evidence…</p>}>
        <ProofPage />
      </Suspense>
    );
  }
  return <MarketPage />;
}

function MarketPage() {
  const {
    session,
    tape,
    observation,
    now,
    refresh,
    players,
    scanFailed,
    age,
    frozen,
    unavailable,
    retry,
  } = useFeed();
  const account = useAccount(session, frozen, refresh);
  const { muted, toggle } = useSound(observation, frozen);
  const m = observation?.market;
  useBell(session, account.device, frozen ? undefined : m);
  const strike = useStrike(frozen ? undefined : m);
  const vm = m && plate(m, now);
  const [remaining, setRemaining] = useState<readonly Hint[]>(() =>
    hints.filter((h) => !preference(h)),
  );
  const traded = account.lastTrade !== undefined;
  useEffect(() => {
    if (!traded) return;
    const timeout = setTimeout(() => {
      for (const hint of hints) remember(hint, "seen");
      setRemaining([]);
    }, 10_000);
    return () => clearTimeout(timeout);
  }, [traded]);

  function retire(h: Hint) {
    if (account.ready) {
      remember(h, "seen");
      setRemaining((old) => dismiss(old, h));
    }
  }
  const show = (h: Hint) => account.ready && remaining.includes(h);
  const owner = account.device?.owner;
  const recorded = session?.mode === "recorded";
  const status = unavailable
    ? "Devnet unavailable"
    : !m
      ? "Connecting…"
      : frozen
        ? `Frozen · ${age}s ago`
        : recorded
          ? "Replay"
          : session?.mode === "practice"
            ? "Practice feed"
            : "Live";
  const disabled = !m || recorded || frozen;
  useTabTitle(disabled || !vm ? status : vm.tabTitle);
  // The keeper may harvest a player before the next account scan. Keep the
  // final open position for the result, even if a public scan was delayed.
  const [finalPlayer, savePlayer] = useState(account.player);
  useEffect(() => {
    if (!vm?.result) savePlayer(account.player);
  }, [account.player, vm?.result]);
  const me = vm?.result && finalPlayer?.owner === owner ? finalPlayer : account.player;
  const garden =
    me && me.seasonId === m?.seasonId ? [me, ...players.filter((p) => p.owner !== owner)] : players;
  const last = account.last;
  return (
    <>
      <header>
        <a className="brand" href="/">
          <Sprig />
          VolGarden
        </a>
        <nav>
          <button type="button" onClick={() => reveal("guide")}>
            How it works
          </button>
          <button type="button" onClick={() => reveal("leaderboard")}>
            Leaderboard
          </button>
        </nav>
        <button
          type="button"
          className="sound"
          onClick={toggle}
          aria-label={muted ? "Unmute" : "Mute"}
        >
          <Speaker mute={muted} />
          <span>{muted ? "Unmute" : "Mute"}</span>
        </button>
        {account.pending ? (
          <strong className="balance">
            {account.cash?.stage === "rejoin"
              ? "DEW sent"
              : account.error && !account.retrying
                ? "Check withdrawal"
                : "Withdrawing…"}
          </strong>
        ) : account.ready && account.player ? (
          <strong className="balance">{format(account.player.balance)}&nbsp;DEW</strong>
        ) : (
          <button
            type="button"
            className="primary play"
            disabled={disabled || !!account.busy || account.retrying}
            onClick={account.play}
          >
            {account.busy || account.retrying
              ? "Working…"
              : account.cash?.cancelled
                ? "Return"
                : "Play"}
            {!account.busy && !account.retrying && !account.cash?.cancelled && (
              <small> +1,000&nbsp;DEW</small>
            )}
          </button>
        )}
      </header>
      <main className={account.player || account.pending ? "joined" : undefined}>
        <div className="heading">
          <Sky storm />
          <h1>
            <span>Don't guess where the price goes. </span>
            <em>Guess how hard it shakes.</em>
          </h1>
          <Sky storm={false} />
        </div>
        <article className={frozen ? "sheet frozen" : "sheet"}>
          <div className={recorded ? "log recorded" : "log"}>
            <div>
              {recorded ? (
                <>
                  <b>Recorded season, not live</b>
                  <button type="button" onClick={retry}>
                    Retry devnet
                  </button>
                </>
              ) : (
                <b className={disabled ? "status paused" : "status"}>{status}</b>
              )}
              <strong>SOL/USD</strong>
              <span>Season {m ? `№ ${m.seasonId.toString().padStart(3, "0")}` : "—"}</span>
            </div>
            <div className="phase">
              {vm?.title}{" "}
              {vm && (vm.phase === "trading" || (vm.phase === "locked" && vm.secondsLeft > 0)) && (
                <b>
                  {vm.secondsLeft}s{vm.phase === "trading" ? " left" : ""}
                </b>
              )}
            </div>
          </div>
          <Trace
            tape={tape}
            m={m}
            striking={strike !== null}
            hint={show("strip")}
            useHint={() => retire("strip")}
          />
          <Scale m={m} />
          <div className="bulletin" aria-live="polite">
            {unavailable || frozen ? (
              <div className="message" role="alert">
                {frozen
                  ? "No fresh data. Showing the last reading while we reconnect."
                  : "No recording available."}{" "}
                <button type="button" onClick={retry}>
                  Retry
                </button>
              </div>
            ) : strike !== null ? (
              <p className="message strike">Bell struck at {strike}s</p>
            ) : vm?.report && m ? (
              <p className="result">
                {vm.report}
                <Payout m={m} players={garden} owner={owner} frozen={frozen} />
              </p>
            ) : vm?.phase === "idle" ? (
              <p className="message">
                Between seasons. The next buy starts a new 120-second season.
              </p>
            ) : show("scale") ? (
              <button type="button" className="hint" onClick={() => retire("scale")}>
                Trade the gap between the marks ×
              </button>
            ) : null}
          </div>
          <Garden
            tape={tape}
            m={m}
            session={session}
            players={garden}
            owner={owner}
            scanFailed={scanFailed}
          />
          <Trade
            m={m}
            now={now}
            disabled={disabled}
            account={account}
            hint={show("trade")}
            useHint={() => retire("trade")}
          />
          <div className="panel">
            <span>
              Crank reads <b>{m?.seasonSamples.toString() ?? "—"}</b>
            </span>
            <span title="A lower bound if the opening was missed">
              New prices{" "}
              <b>{observation ? (observation.exact ? "" : "≥") + observation.changes : "—"}</b>
            </span>
            <span>
              Your network fees <b>0&nbsp;SOL</b>
            </span>
            <span>
              Last trade <b>{account.lastTrade ?? "—"}</b>
            </span>
            {session && (
              <a href={explorer(session.program)} target="_blank" rel="noreferrer">
                Program ↗
              </a>
            )}
            {last ? (
              <a
                href={
                  "https://explorer.solana.com/tx/" +
                  last.signature +
                  (last.layer === "base"
                    ? "?cluster=devnet"
                    : `?cluster=custom&customUrl=${encodeURIComponent(session?.rollupRpc ?? "")}`)
                }
                target="_blank"
                rel="noreferrer"
              >
                Last tx ↗
              </a>
            ) : (
              <span>Last tx —</span>
            )}
            <a href="/proof">Proof ↗</a>
          </div>
        </article>
        <div className="notes">
          <details id="guide">
            <summary>How it works</summary>
            <p>
              Bigger price moves in either direction pay Storm more, smaller ones pay Calm more, and
              a pair always pays 1&nbsp;DEW.
            </p>
            <p>
              The trace follows SOL/USD returns. Shaking now measures the season so far. Market
              expects translates the pool price to the same scale. One basis point (bp) is 0.01%.
            </p>
            <p>
              Trade for 90&nbsp;seconds. Then a random second from 90 to 119 decides the payout. At
              the line{vm ? ` (${vm.line.toFixed(1)}\u00a0bp)` : ""}, both shares pay 0.50. The
              quoted maximum assumes a full 1&nbsp;DEW per share. Buys and sales include a{" "}
              {m ? format(m.config.feePpm * 100n) : "1"}% pool fee, with 1% price tolerance on the
              quote you click.
            </p>
            <p>
              Solana devnet · DEW is a test token with no value. We fund the pool and run the
              labelled bots. MagicBlock supplies the crank and price feed. Missing coverage or a
              timed-out bell makes the season VOID.
            </p>
          </details>
          <Rankings session={session} m={m} owner={owner} />
          <div>
            <Withdrawal account={account} disabled={disabled} />
          </div>
        </div>
      </main>
      <footer>
        Solana devnet · MagicBlock Ephemeral Rollup <span>Test DEW has no monetary value.</span>
      </footer>
    </>
  );
}
const root = document.getElementById("root");
if (root) createRoot(root).render(<App />);
