import { hasPosition, type MarketView, type PlayerView, positionValue } from "@volgarden/domain";
import { type RefObject, useEffect, useEffectEvent, useRef, useState } from "react";
import {
  drawingSecond,
  drawPlant,
  drawStrip,
  landscape,
  rain,
  stormStrength,
  weather,
} from "./drawing";
import {
  format,
  names,
  type Observation,
  plants,
  plate,
  seasonProfit,
  shareResult,
  signed,
} from "./model";
import type { Session } from "./session";

export const explorer = (id: string) =>
  `https://explorer.solana.com/address/${encodeURIComponent(id)}?cluster=devnet`;
type Tape = RefObject<Observation | undefined>;
type Painter = (
  c: CanvasRenderingContext2D,
  w: number,
  h: number,
  frame: Observation | undefined,
  reduced: boolean,
) => void;

const visible = new Set<() => void>();
let frameId: number | undefined;
function schedule() {
  if (document.hidden || !visible.size) {
    if (frameId !== undefined) cancelAnimationFrame(frameId);
    frameId = undefined;
  } else if (frameId === undefined) {
    frameId = requestAnimationFrame(() => {
      frameId = undefined;
      if (!document.hidden) for (const update of visible) update();
      schedule();
    });
  }
}
function watch(canvas: HTMLCanvasElement, update: () => void) {
  const observer = new IntersectionObserver(([entry]) => {
    if (entry.isIntersecting) visible.add(update);
    else visible.delete(update);
    if (visible.size) document.addEventListener("visibilitychange", schedule);
    else document.removeEventListener("visibilitychange", schedule);
    schedule();
  });
  observer.observe(canvas);
  return () => {
    observer.disconnect();
    visible.delete(update);
    if (!visible.size) document.removeEventListener("visibilitychange", schedule);
    schedule();
  };
}

// The feed writes the ref on delivery. There is no synthetic clock for the plot,
// weather or stems, even if the display refreshes much faster than the feed.
function Surface({ paint, tape, revision }: { paint: Painter; tape?: Tape; revision?: unknown }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const render = useEffectEvent(paint);
  const version = useRef(0);
  useEffect(() => {
    version.current++;
  }, [revision]);
  useEffect(() => {
    const canvas = ref.current;
    const c = canvas?.getContext("2d");
    if (!canvas || !c) return;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    let last: Observation | undefined;
    let rendered = -1;
    const redraw = () => {
      const { width: w, height: h } = canvas.getBoundingClientRect();
      const dpr = Math.min(3, devicePixelRatio);
      if (!w || !h) return;
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      c.clearRect(0, 0, w, h);
      rendered = version.current;
      last = tape?.current;
      render(c, w, h, last, reduced.matches);
    };
    const stop = watch(canvas, () => {
      if (rendered !== version.current || last !== tape?.current) redraw();
    });
    const invalidate = () => {
      rendered = -1;
    };
    const resize = new ResizeObserver(invalidate);
    resize.observe(canvas);
    reduced.addEventListener("change", invalidate);
    return () => {
      stop();
      resize.disconnect();
      reduced.removeEventListener("change", invalidate);
    };
  }, [tape]);
  return <canvas ref={ref} />;
}

// Only strike for a callback we witnessed. Opening an already settled season
// shows the final ink immediately.
export function useStrike(m?: MarketView) {
  const [watching, setWatching] = useState<bigint>();
  const season = m?.seasonId;
  const phase = m?.phase;
  const result = m && plate(m).result;
  const strike =
    result &&
    !result.void &&
    watching === season &&
    !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
      ? result.bell
      : null;
  useEffect(() => {
    if (phase === "live" || phase === "drawing") {
      setWatching(season);
    } else if (strike !== null) {
      const timer = setTimeout(() => setWatching(undefined), 650);
      return () => clearTimeout(timer);
    } else setWatching(undefined);
  }, [phase, season, strike]);
  return strike;
}

export function Trace({
  tape,
  m,
  striking,
  hint,
  useHint,
}: {
  tape: Tape;
  m?: MarketView;
  striking: boolean;
  hint: boolean;
  useHint: () => void;
}) {
  const result = m && plate(m).result;
  const warming = m?.seasonId === 0n;
  const drawing = m && drawingSecond(m, true) !== null;
  const bell = result && !result.void ? result.bell : null;
  return (
    <div className="strip">
      <div className="roll">
        <Surface
          tape={tape}
          revision={striking}
          paint={(c, w, h, frame, reduced) => {
            // The canvas may see the callback before the next text refresh.
            const arriving = drawing && frame?.market.seasonId === m?.seasonId;
            drawStrip(c, w, h, frame, reduced, !reduced && (arriving || striking) ? 1 : 0);
          }}
        />
        <span className={drawing ? "lockLabel drawing" : "lockLabel"}>
          {warming ? (
            "Warm-up"
          ) : drawing ? (
            "Drawing"
          ) : bell === null ? (
            <>
              <svg
                width="11"
                height="12"
                viewBox="0 0 11 12"
                fill="none"
                stroke="currentColor"
                aria-hidden="true"
              >
                <rect x="1" y="5" width="9" height="6" />
                <path d="M3 5V3a2.5 2.5 0 0 1 5 0V5" />
              </svg>{" "}
              Locked
            </>
          ) : (
            `Bell · ${bell}s`
          )}
        </span>
      </div>
      <div className="times">
        {[0, 15, 30, 45, 60, 75, 90, 105, 120].map((n) => (
          <span key={n}>{warming ? n - 120 : n}s</span>
        ))}
      </div>
      {hint && (
        <button type="button" className="hint" onClick={useHint}>
          Tall spikes mean bigger moves ×
        </button>
      )}
    </div>
  );
}

export function Scale({ m }: { m?: MarketView }) {
  const v = m && plate(m);
  const a = v?.real,
    b = v?.voided ? null : v?.result ? v.line : v?.expected;
  const value = (n?: number | null) => (n == null ? "—" : n.toFixed(1));
  const unit = (n: number) => (n / (v?.scale ?? 1)) * 100;
  const x = unit(a ?? 0),
    y = unit(b ?? 0);
  const strike = v && !v.result && !v.voided && v.expected !== null ? `${unit(v.line)}%` : null;
  return (
    <section className="scale" aria-label="Volatility in basis points">
      <div className="now">
        <span>{v?.result && !v.result.void ? "It shook" : "Shaking now"}</span>
        <strong>
          {value(a)}&nbsp;<small>bp</small>
        </strong>
      </div>
      <div className="ruler">
        {strike && (
          <b className="lineLabel" style={{ left: `clamp(34px, ${strike}, 100% - 34px)` }}>
            0.50 line
          </b>
        )}
        <svg width="100%" height="44" aria-hidden="true">
          <defs>
            <pattern
              id="gap"
              width="4"
              height="4"
              patternUnits="userSpaceOnUse"
              patternTransform="rotate(32)"
            >
              <path d="M0 0V4" stroke="currentColor" strokeWidth="1.5" />
            </pattern>
          </defs>
          <line x1="0" x2="100%" y1="22" y2="22" stroke="currentColor" />
          {Array.from({ length: 61 }, (_, i) => i).map((i) => (
            <line
              key={i}
              x1={`${(i / 60) * 100}%`}
              x2={`${(i / 60) * 100}%`}
              y1={i % 5 ? 19 : 15}
              y2={i % 5 ? 25 : 29}
              stroke="currentColor"
              strokeWidth=".8"
            />
          ))}
          {a != null && b != null && (
            <rect
              x={`${Math.min(x, y)}%`}
              y="14"
              width={`${Math.abs(x - y)}%`}
              height="16"
              fill="url(#gap)"
            />
          )}
          {a != null && (
            <g className="now">
              <line
                x1={`${x}%`}
                x2={`${x}%`}
                y1="15"
                y2="36"
                strokeWidth="3"
                stroke="currentColor"
              />
              <circle cx={`${x}%`} cy="17" r="5" fill="currentColor" />
            </g>
          )}
          {b != null && (
            <g className="expected">
              <line
                x1={`${y}%`}
                x2={`${y}%`}
                y1="14"
                y2="36"
                strokeWidth="3"
                stroke="currentColor"
              />
              <svg aria-hidden="true" x={`${y}%`} y="34" overflow="visible">
                <path d="M0 -7L7 0L0 7L-7 0Z" fill="currentColor" />
              </svg>
            </g>
          )}
          {strike && (
            <line
              className="strikeLine"
              x1={strike}
              x2={strike}
              y1="11"
              y2="41"
              stroke="var(--ink)"
              strokeWidth="1.5"
            />
          )}
        </svg>
        <div className="ends">
          {v?.voided ? (
            <b className="equal">Both sides pay 0.50</b>
          ) : (
            <>
              <b>← Calm pays more</b>
              <b>Storm pays more →</b>
            </>
          )}
        </div>
      </div>
      <div className="expected">
        <span>{v?.voided ? "VOID" : v?.result ? "The line" : "Market expects"}</span>
        <strong>
          {value(b)}&nbsp;<small>bp</small>
        </strong>
      </div>
    </section>
  );
}

export function Garden({
  tape,
  m,
  session,
  players,
  owner,
  scanFailed,
}: {
  tape: Tape;
  m?: MarketView;
  session?: Session;
  players: PlayerView[];
  owner?: string;
  scanFailed: boolean;
}) {
  const [chosen, setChosen] = useState("");
  const specimens = m ? plants(m, players, owner) : [];
  const selected = specimens.find((p) => p.id === chosen);
  function label(address: string) {
    const bot = session?.bots.find((bot) => bot.owner === address);
    return owner === address ? "you" : bot ? `bot · ${bot.name}` : `${address.slice(0, 5)}…`;
  }
  return (
    <section className="garden" aria-label="Garden of open positions">
      <Surface paint={landscape} />
      <Surface
        tape={tape}
        paint={(c, w, h, view) => {
          if (view) weather(c, w, h, stormStrength(plate(view.market).ratio));
        }}
      />
      <div className="beds">
        {specimens.map((plant) => {
          const tag = label(plant.owner);
          return (
            <button
              key={plant.id}
              className={plant.own ? "plant own" : "plant"}
              type="button"
              aria-label={`${tag} · ${names[plant.side]} · ${format(plant.value)} DEW`}
              aria-expanded={chosen === plant.id}
              onPointerEnter={(e) => {
                if (e.pointerType === "mouse") setChosen(plant.id);
              }}
              onClick={() => setChosen(plant.id)}
            >
              <Surface
                tape={tape}
                revision={plant.value}
                paint={(c, w, h, view, reduced) => {
                  if (!view) return;
                  const strength = stormStrength(plate(view.market).ratio);
                  drawPlant(
                    c,
                    w,
                    h,
                    plant,
                    strength,
                    reduced ? 0 : Number(view.market.seasonSamples),
                  );
                }}
              />
              <span>{tag.startsWith("bot") ? "bot" : tag}</span>
            </button>
          );
        })}
      </div>
      <Surface
        tape={tape}
        paint={(c, w, h, view, reduced) => {
          if (!view) return;
          const strength = stormStrength(plate(view.market).ratio);
          rain(c, w, h, strength, reduced ? 0 : Number(view.market.seasonSamples));
        }}
      />
      {scanFailed && <span className="gardenNote">Position scan delayed</span>}
      {selected && (
        <aside className="specimen">
          <button
            type="button"
            className="close"
            aria-label="Close plant details"
            onClick={() => setChosen("")}
          >
            ×
          </button>
          <b>
            {label(selected.owner)} · {names[selected.side]}
          </b>
          <span>
            {format(selected.shares)}&nbsp;shares · {format(selected.value)}&nbsp;DEW
          </span>
          <span>{selected.owner}</span>
          <a href={explorer(selected.owner)} target="_blank" rel="noreferrer">
            View owner ↗
          </a>
        </aside>
      )}
    </section>
  );
}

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
  frozen,
}: {
  m: MarketView;
  players: PlayerView[];
  owner?: string;
  frozen: boolean;
}) {
  const result = plate(m).result;
  const me = players.find((p) => p.owner === owner && p.seasonId === m.seasonId);
  const payout = result && me && hasPosition(me) ? positionValue(me, result.stormPpm) : undefined;
  const [step, setStep] = useState(0);
  useEffect(() => {
    if (payout === undefined || frozen) return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      setStep(4);
      return;
    }
    setStep(0);
    let count = 0;
    const timer = setInterval(() => {
      setStep(++count);
      if (count === 4) clearInterval(timer);
    }, 250);
    return () => clearInterval(timer);
  }, [payout, frozen]);
  if (!me || !result) return null;
  const profit = seasonProfit(me, payout ?? 0n);
  const text = shareResult(me, result, location.origin);
  return (
    <>
      {" "}
      <b className={profit < 0n ? "loss" : undefined}>
        {payout === undefined
          ? `Your season · ${signed(profit)} DEW`
          : `Your payout · ${format((payout * BigInt(step)) / 4n)}\u00a0DEW (${signed(profit)})`}
      </b>
      {text && (
        <>
          {" "}
          <CopyResult key={text} text={text} />
        </>
      )}
    </>
  );
}
