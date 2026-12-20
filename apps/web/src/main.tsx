import { lazy, Suspense, useEffect, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { type Account, useAccount } from "./account";
import { Drawer, useDrawer } from "./drawer";
import { Speaker, Sprig } from "./etchings";
import { useBell, useFeed } from "./feed";
import { Readings, Result, Scale, Trace, useStrike } from "./instruments";
import { dismiss, format, type Hint, hints, plate } from "./model";
import { explorer, Scene } from "./scene";
import { pairLabel } from "./session";
import { preference, remember, useSound } from "./sound";
import { Trade } from "./trading";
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
  const [attempt, setAttempt] = useState(0);
  return <MarketScreen key={attempt} retry={() => setAttempt((n) => n + 1)} />;
}

function MarketScreen({ retry }: { retry: () => void }) {
  const {
    session,
    tape,
    observation,
    now,
    refresh,
    players,
    epoch,
    scanFailed,
    age,
    frozen,
    unavailable,
  } = useFeed();
  const m = observation?.market;
  const live = useAccount(session, frozen, refresh, m);
  // A reply may still arrive while disconnected. Let the journal advance,
  // but keep the displayed account in sync with the frozen market.
  const [held, hold] = useState<Account>();
  useLayoutEffect(() => {
    if (frozen && !held) hold(live);
    if (!frozen && held) hold(undefined);
  }, [frozen, held, live]);
  const account = frozen && held ? held : live;
  const { muted, toggle } = useSound(observation, frozen);
  useBell(session, account.device, frozen ? undefined : m);
  const [witnessed, setWitnessed] = useState<bigint>();
  const strike = useStrike(frozen || session?.mode === "recorded" ? undefined : m, setWitnessed);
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
  const pair = pairLabel(session?.feedAddress);
  const status = unavailable
    ? "Devnet unavailable"
    : !m
      ? "Connecting…"
      : frozen
        ? `Frozen · ${age}s ago`
        : recorded
          ? "Replay"
          : vm?.paused
            ? "Price feed paused"
            : session?.mode === "practice"
              ? "Practice feed"
              : "Live";
  const disabled = !m || recorded || frozen;
  useTabTitle(disabled || !vm ? status : vm.tabTitle);
  const me = vm?.result
    ? account.finalPlayer?.owner === owner
      ? account.finalPlayer
      : undefined
    : account.player;
  const withPlayer = (p: typeof me) =>
    p && p.seasonId === m?.seasonId
      ? [p, ...players.filter((row) => row.owner !== owner)]
      : players;
  const receipt = account.receipt;
  const garden = withPlayer(
    receipt && receipt.before === me && m?.phase === "live" ? receipt.plant : me,
  );
  const last = account.last;
  const drawer = useDrawer(account.pending);
  const first = !recorded && !account.ready && !account.pending;
  const mode = first ? "first" : vm?.result ? "result" : "trade";
  const warning =
    unavailable || frozen ? (
      <div className="message" role="alert">
        {frozen
          ? "No fresh data. Showing the last reading while we reconnect."
          : "No recording available."}{" "}
        <button type="button" onClick={retry}>
          Retry
        </button>
      </div>
    ) : recorded ? (
      <div className="message">
        Devnet is out of reach. This is season {m?.seasonId.toString()}, replayed.{" "}
        <button type="button" onClick={retry}>
          Retry devnet
        </button>
      </div>
    ) : null;
  const result =
    m && vm?.result ? (
      <Result flashing={strike?.flash} m={m} players={withPlayer(me)} owner={owner} />
    ) : null;
  return (
    <div className={strike?.flash ? "market paper" : "market"} data-bolt={!!strike}>
      <main>
        <Scene
          {...{ mode, m, session, tape, scanFailed, owner }}
          players={garden}
          epoch={epoch}
          confirmed={receipt?.seasonId === m?.seasonId ? receipt : undefined}
          celebrate={witnessed !== undefined && witnessed === m?.seasonId && !strike?.flash}
          frozen={frozen}
          flash={strike?.flash}
          bolt={!!strike}
        >
          <header>
            <a className="brand" href="/">
              <Sprig />
              VolGarden
            </a>
            <div className={recorded ? "log recorded" : "log"}>
              {pair && <strong>{pair}</strong>}
              <span>Season {m?.seasonId.toString() ?? "—"}</span>
              <span className="phase">
                {vm?.result ? (vm.result.void ? "Void" : "Settled") : vm?.title}
              </span>
              <b className={disabled || vm?.paused ? "status paused" : "status"}>
                {recorded ? "Recorded season, not live" : status}
              </b>
              {vm?.phase === "trading" && <span className="sr">{vm.secondsLeft}s left</span>}
            </div>
            <nav aria-label="Main">
              <button className="wide" type="button" onClick={() => drawer.open("guide")}>
                How it works
              </button>
              <button className="wide" type="button" onClick={() => drawer.open("leaderboard")}>
                Leaderboard
              </button>
              <a className="wide" href="/proof">
                Proof
              </a>
              <button
                type="button"
                className="sound"
                onClick={toggle}
                aria-label={muted ? "Unmute" : "Mute"}
              >
                <Speaker mute={muted} />
              </button>
              {!recorded && (account.pending || account.player) && (
                <button
                  type="button"
                  className="balance"
                  aria-label="Take your DEW home"
                  title="Withdraw"
                  aria-description={
                    account.player ? `${format(account.player.balance)} DEW` : undefined
                  }
                  onClick={() => drawer.open("cash")}
                >
                  {account.pending
                    ? account.cash?.stage === "rejoin"
                      ? "DEW sent"
                      : account.error && !account.retrying
                        ? "Check withdrawal"
                        : "Withdrawing…"
                    : account.player && <>{format(account.player.balance)}&nbsp;DEW</>}
                </button>
              )}
              <button
                type="button"
                className="menu"
                aria-label="Open menu"
                onClick={() => drawer.open("guide")}
              >
                <svg
                  width="24"
                  height="18"
                  viewBox="0 0 24 18"
                  stroke="currentColor"
                  strokeWidth="2"
                  aria-hidden="true"
                >
                  <path d="M0 2H24M0 9H24M0 16H24" />
                </svg>
              </button>
            </nav>
          </header>
          <Trace m={m} />
          {first ? (
            <section className="welcome">
              <h1>
                Don’t guess where
                <br />
                the price goes.
                <br />
                <em>
                  Guess how hard
                  <br />
                  it shakes.
                </em>
              </h1>
              <button
                type="button"
                className="primary play"
                disabled={disabled || !!account.busy || account.retrying}
                onClick={account.play}
              >
                {account.busy || account.retrying ? (
                  "Working…"
                ) : account.cash?.cancelled ? (
                  "Return"
                ) : (
                  <>
                    Play{" "}
                    <small>
                      +1,000 DEW <span>for new players</span>
                    </small>
                  </>
                )}
              </button>
              <p>No wallet, no SOL, no sign-up. DEW is a test token on Solana devnet.</p>
              <div className="tradeNote">
                {account.error && <span role="alert">{account.error}</span>}
                {warning}
              </div>
            </section>
          ) : (
            (result ?? <Readings m={m} now={now} />)
          )}
        </Scene>
        {first && result}
        <Scale m={m} />
        <Trade
          m={m}
          now={now}
          disabled={disabled}
          account={account}
          preview={first}
          recorded={recorded}
          hint={show("trade")}
          useHint={() => retire("trade")}
        />
        <div className="bulletin" aria-live="polite">
          {!first && warning}
          {!result &&
            (vm?.report ??
              (vm?.phase === "idle"
                ? "Between seasons. The next buy starts a new 120-second season."
                : null))}
        </div>
        <div className="panel">
          <span>
            Fresh readings <b>{m?.seasonSamples.toString() ?? "—"}</b>
          </span>
          <span title="A lower bound if the opening was missed">
            New prices{" "}
            <b>{observation ? (observation.exact ? "" : "≥") + observation.changes : "—"}</b>
          </span>
          {m && !recorded && (
            <span>
              Your network fees <b>0&nbsp;SOL</b>
            </span>
          )}
          {!recorded && (
            <span>
              Last trade <b>{account.lastTrade ?? "—"}</b>
            </span>
          )}
          {session && (
            <a href={explorer(session.program)} target="_blank" rel="noreferrer">
              Program ↗
            </a>
          )}
          {recorded ? null : last ? (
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
          <span>Devnet test token, no value</span>
        </div>
        <div className="tips">
          {show("strip") && (
            <button type="button" className="hint" onClick={() => retire("strip")}>
              Tall spikes mean bigger moves ×
            </button>
          )}
          {show("scale") && (
            <button type="button" className="hint" onClick={() => retire("scale")}>
              Trade the gap between now and expected ×
            </button>
          )}
        </div>
      </main>
      <Drawer {...drawer} {...{ account, session, m, now, frozen, disabled }} />
      <footer>
        Solana devnet · MagicBlock Ephemeral Rollup <span>Test DEW has no monetary value.</span>
      </footer>
    </div>
  );
}
const root = document.getElementById("root");
if (root) createRoot(root).render(<App />);
