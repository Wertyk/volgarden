import {
  hasPosition,
  type MarketView,
  type PlayerView,
  positionValue,
  SEASON_SECONDS,
} from "@volgarden/domain";
import { useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { drawingSecond } from "./drawing";
import { displayedPair, format, plate, seasonProfit, shareResult, signed } from "./model";

function CopyResult({ text }: { text: string }) {
  const [label, setLabel] = useState("Copy result");
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setLabel("Copied");
    } catch {
      setLabel("Copy failed");
    }
  }
  return (
    <button type="button" className="copyResult" onClick={copy}>
      {label}
    </button>
  );
}

export function Payout({
  m,
  players,
  owner,
  flashing,
}: {
  m: MarketView;
  players: PlayerView[];
  owner?: string;
  flashing?: boolean;
}) {
  const result = plate(m).result;
  const me = players.find((p) => p.owner === owner && p.seasonId === m.seasonId);
  const payout = result && me && hasPosition(me) ? positionValue(me, result.stormPpm) : undefined;
  if (!me || !result) return null;
  const profit = seasonProfit(me, payout ?? 0n);
  const text = shareResult(me, result, location.origin);
  return (
    <>
      {" "}
      <b className={profit < 0n ? "loss" : undefined}>
        {payout === undefined
          ? `Your season · ${signed(profit)} DEW`
          : `Your payout · ${format(payout)}\u00a0DEW (${signed(profit)})`}
      </b>
      {text && !flashing && (
        <>
          {" "}
          <CopyResult key={text} text={text} />
        </>
      )}
    </>
  );
}

export function useStrike(m?: MarketView, onWitness?: (season: bigint) => void) {
  const witness = useEffectEvent((season: bigint) => onWitness?.(season));
  const [strike, setStrike] = useState<{ bell: number; flash: boolean } | null>(null);
  const watched = useRef<bigint | undefined>(undefined);
  const settled = useRef(-1n);
  const season = m?.seasonId;
  const phase = m?.phase;
  const result = m?.results.find((r) => r.seasonId === season);
  // Only test the arrival time once. Later ticks must not shorten the bolt.
  const arrivedInTime = useEffectEvent(() => {
    if (!m) return false;
    const delay = m.lastAt - m.openedAt - SEASON_SECONDS;
    return delay >= 0n && delay <= 15n;
  });
  const bell = result && !result.void ? result.bell : null;
  useLayoutEffect(() => {
    const witnessed =
      season !== undefined && season === watched.current && season > settled.current;
    // A temporary disconnect has no new season information.
    if (phase === "live" || phase === "drawing") watched.current = season;
    if (season !== undefined && phase === "idle" && season > settled.current)
      settled.current = season;
    const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (!witnessed || bell === null || !arrivedInTime() || document.hidden) {
      setStrike(null);
      return;
    }
    witness(season);
    if (media?.matches) {
      setStrike(null);
      return;
    }
    setStrike({ bell, flash: true });
    const stop = () => {
      clearTimeout(paper);
      clearTimeout(bolt);
      setStrike(null);
    };
    const paper = setTimeout(() => setStrike({ bell, flash: false }), 280);
    const bolt = setTimeout(stop, 3000);
    document.addEventListener("visibilitychange", stop);
    media?.addEventListener?.("change", stop);
    return () => {
      clearTimeout(paper);
      clearTimeout(bolt);
      document.removeEventListener("visibilitychange", stop);
      media?.removeEventListener?.("change", stop);
    };
  }, [phase, season, bell]);
  return strike;
}

export function Trace({ m }: { m?: MarketView }) {
  const result = m && plate(m).result;
  const warming = m?.seasonId === 0n;
  const drawing = m && drawingSecond(m, true) !== null;
  return (
    <div className="strip">
      <div className="times">
        {[0, 15, 30, 45, 60, 75, 90, 105, 120].map((n) => (
          <span key={n}>{warming ? n - 120 : n}s</span>
        ))}
      </div>
      <div className="roll">
        <span className="lockLabel">
          {warming
            ? "Warm-up"
            : drawing
              ? "Drawing"
              : result
                ? result.void
                  ? "No bell drawn"
                  : `Bell · ${result.bell}s`
                : "Locked"}
        </span>
      </div>
    </div>
  );
}

export function Readings({ m, now }: { m?: MarketView; now?: bigint }) {
  const v = m && plate(m, now);
  const real = v?.real?.toFixed(1) ?? "—";
  const title =
    v?.phase === "warmingUp"
      ? "Warm-up"
      : v?.phase === "locked"
        ? "Time to draw"
        : v?.phase === "drawing"
          ? "Drawing"
          : "Time to trade";
  return (
    <div className="readings">
      <div className="reading now">
        <em>Shaking now</em>
        <strong className={real.length > 4 ? "long" : undefined}>{real}</strong> <span>bp</span>
      </div>
      <div className="reading expected">
        <em>{title}</em>
        <strong>{v && v.secondsLeft > 0 ? v.secondsLeft : "—"}</strong> <span>s</span>
      </div>
    </div>
  );
}

export function Result({
  m,
  players,
  owner,
  flashing,
}: {
  flashing?: boolean;
  m: MarketView;
  players: PlayerView[];
  owner?: string;
}) {
  const v = plate(m);
  if (!v.result) return null;
  const split = displayedPair(v.result.stormPpm);
  return (
    <section className="result" aria-live="polite">
      {v.result.void ? (
        <>
          <h2>
            {v.result.voidReason === 1 ? "Too many prices went missing." : "The bell timed out."}
          </h2>
          <p>{m.coveredSeconds} of 120 seconds measured, 100 needed.</p>
          <p>VOID · Both sides pay 0.50.</p>
        </>
      ) : (
        <>
          <h2>
            It shook {v.real?.toFixed(1)}.<br />
            The line was {v.line.toFixed(1)}.
          </h2>
          <p>
            Calm pays {split.calm} · Storm pays {split.storm}
          </p>
        </>
      )}
      <div>
        <Payout {...{ m, players, owner, flashing }} />
      </div>
    </section>
  );
}

export function Scale({ m }: { m?: MarketView }) {
  const v = m && plate(m);
  const a = v?.real;
  const b = v?.expected;
  const line = 50;
  // Even the diamond's outline fits within 5% of the narrowest ruler.
  function position(value: number | null | undefined) {
    if (value == null || !v) return line;
    if (value <= 0) return 5;
    return Math.max(5, Math.min(95, line + 33 * Math.log2(value / v.line)));
  }
  const x = position(a);
  const y = position(b);
  const mark = v && !v.voided;
  return (
    <section className="scale" aria-label="Volatility in basis points">
      <div className="ruler">
        <div className="ends">
          {v?.voided ? (
            <b>Both sides pay 0.50</b>
          ) : (
            <>
              <span>
                ← Calm<span> pays more</span>
              </span>
              <span>
                Storm<span> pays more</span> →
              </span>
            </>
          )}
        </div>
        <svg width="100%" height="28" aria-hidden="true">
          <line x1="0" x2="100%" y1="14" y2="14" stroke="currentColor" strokeWidth="2" />
          {Array.from({ length: 41 }, (_, i) => i).map((i) => (
            <line
              key={i}
              x1={`${2.5 * i}%`}
              x2={`${2.5 * i}%`}
              y1="9"
              y2="19"
              stroke="currentColor"
            />
          ))}
          {mark && (
            <line
              className="strikeLine"
              x1={`${line}%`}
              x2={`${line}%`}
              y1="0"
              y2="28"
              stroke="currentColor"
              strokeWidth="3"
            />
          )}
          {mark && a != null && (
            <g fill="#e4502a">
              <rect
                x={`${Math.min(x, line)}%`}
                width={`${Math.abs(x - line)}%`}
                y="11"
                height="6"
              />
              <circle cx={`${x}%`} cy="14" r="10" stroke="var(--bg)" strokeWidth="2" />
            </g>
          )}
          {mark && b != null && (
            <g className="expected">
              <svg aria-hidden="true" x={`${y}%`} y="14" overflow="visible">
                <path
                  d="M0 -12L12 0L0 12L-12 0Z"
                  fill="currentColor"
                  stroke="var(--bg)"
                  strokeWidth="2"
                />
              </svg>
            </g>
          )}
        </svg>
        {mark && a != null && (
          <span
            className="now"
            style={{ left: `clamp(min(38%, 228px), ${x}%, 100% - min(38%, 228px))` }}
          >
            {v.result ? "it shook" : "now"} <strong>{a.toFixed(1)} bp</strong>
          </span>
        )}
        {!v?.voided && !v?.result && (
          <div className="expected" style={{ left: `clamp(14ch, ${y}%, 100% - 14ch)` }}>
            <span>Market expects</span> <strong>{b?.toFixed(1) ?? "—"} bp</strong>
          </div>
        )}
      </div>
    </section>
  );
}
