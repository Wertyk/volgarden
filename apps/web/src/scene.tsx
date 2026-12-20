import { hasPosition, type MarketView, type PlayerView, positionValue } from "@volgarden/domain";
import { Fragment, type ReactNode, type RefObject, useLayoutEffect, useRef, useState } from "react";
import { renderer } from "./drawing";
import { type GardenView, gardenMotion, win } from "./garden";
import { type Bed, type Box, labelSize, layout, ownerCard, type Stage } from "./geometry";
import { format, names, type Observation, plants, shortAddress } from "./model";
import { ownerLabel, type Session } from "./session";

export const explorer = (id: string) =>
  `https://explorer.solana.com/address/${encodeURIComponent(id)}?cluster=devnet`;
const empty = { x: 0, y: 0, w: 0, h: 0 };
type Tape = RefObject<Observation | undefined>;

function Canvas({
  stage,
  garden,
  tape,
  frozen,
  flash,
  bolt,
  proof,
}: {
  stage: Stage;
  garden: GardenView;
  tape?: Tape;
  frozen: boolean;
  flash: boolean;
  bolt: boolean;
  proof: boolean;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const invalidate = useRef<(snap: boolean) => void>(() => {});
  const dirty = useRef(true);
  const current = useRef({ stage, garden, flash, bolt, proof, frozen });
  useLayoutEffect(() => {
    const old = current.current;
    current.current = { stage, garden, flash, bolt, proof, frozen };
    const snap =
      frozen ||
      old.frozen ||
      old.stage.width !== stage.width ||
      old.garden.first !== garden.first ||
      old.garden.owner !== garden.owner;
    if (
      snap ||
      old.stage !== stage ||
      old.flash !== flash ||
      old.bolt !== bolt ||
      old.garden.win !== garden.win ||
      old.garden.beds.length !== garden.beds.length ||
      garden.beds.some(({ plant, box }, i) => {
        const prior = old.garden.beds[i];
        return (
          prior.plant.id !== plant.id ||
          prior.plant.shares !== plant.shares ||
          prior.box.x !== box.x ||
          prior.box.h !== box.h ||
          prior.box.w !== box.w
        );
      })
    )
      dirty.current = true;
    invalidate.current(snap);
  });
  useLayoutEffect(() => {
    const canvas = ref.current;
    if (!canvas || typeof IntersectionObserver === "undefined") return;
    const c = canvas.getContext("2d");
    if (!c) return;
    const draw = renderer(c);
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let visible = false;
    let last: Observation | undefined;
    let previous = -Infinity;
    let frame: number | undefined;
    const transitions = gardenMotion();
    let animating = false;
    let shifted = false;
    function align(beds: Bed[]) {
      const targets = current.current.garden.beds;
      const buttons = canvas?.parentElement?.querySelectorAll<HTMLButtonElement>(".plant");
      if (!buttons) return;
      shifted = false;
      for (const [i, button] of buttons.entries()) {
        const a = beds[i]?.label,
          b = targets[i]?.label;
        if (!a || !b) continue;
        const offset = a.x - b.x + (a.w - b.w) / 2;
        if (offset) {
          button.style.transform = `translateX(${offset}px)`;
          shifted = true;
        } else if (button.style.transform) button.style.transform = "";
      }
    }
    const active = () => visible && !document.hidden;
    const paint = () => {
      const view = tape?.current;
      if (!dirty.current && !animating && last === view) return;
      last = view;
      dirty.current = false;
      const state = transitions.frame(performance.now());
      const effect = current.current.garden.win ?? "";
      if (canvas.dataset.win !== effect) canvas.dataset.win = effect;
      if (canvas.dataset.animating !== String(state.active))
        canvas.dataset.animating = String(state.active);
      if (shifted || state.beds.some((b) => b.target)) align(state.beds);
      animating = state.active;
      draw({ ...current.current, ...state, tape: view, reduced: motion.matches });
    };
    const tick = (time: number) => {
      frame = undefined;
      if (!active() || motion.matches) return;
      if (time - previous >= 32) {
        previous = time;
        paint();
      }
      frame = requestAnimationFrame(tick);
    };
    function sync() {
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
      dirty.current = true;
      transitions.update(current.current.garden, performance.now(), true);
      if (!active()) return;
      if (motion.matches || proof) paint();
      else frame = requestAnimationFrame(tick);
    }
    invalidate.current = (snap) => {
      const now = performance.now();
      transitions.update(current.current.garden, now, snap || !active() || motion.matches);
      if (dirty.current && active() && !motion.matches) align(transitions.frame(now).beds);
      if (active() && (motion.matches || proof)) paint();
    };
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      sync();
    });
    observer.observe(canvas);
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("resize", sync);
    motion.addEventListener("change", sync);
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      observer.disconnect();
      motion.removeEventListener("change", sync);
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("resize", sync);
    };
  }, [tape, proof]);
  return <canvas ref={ref} />;
}

// The feed and account only supply post-close observations in idle. A
// subsequent empty account must reconcile with the payout to keep its plant.
function useGardenPlayers(m: MarketView | undefined, players: PlayerView[]) {
  const [retained, setRetained] = useState<PlayerView[]>([]);
  const season = m?.seasonId;
  const result = m?.results.find((r) => r.seasonId === season);
  const rows = new Map<string, PlayerView>();
  if (result) {
    for (const row of retained) if (row.seasonId === season) rows.set(row.owner, row);
    for (const row of players) {
      if (row.seasonId !== season) continue;
      if (hasPosition(row)) rows.set(row.owner, row);
      else {
        const prior = rows.get(row.owner);
        if (
          prior &&
          (prior.invested !== row.invested ||
            prior.proceeds + positionValue(prior, result.stormPpm) !== row.proceeds)
        )
          rows.delete(row.owner);
      }
    }
  }
  const next = [...rows.values()];
  useLayoutEffect(() => {
    if (next.length !== retained.length || next.some((row, i) => row !== retained[i]))
      setRetained(next);
  }, [next, retained]);
  return result ? next : players;
}

export function Scene({
  m,
  session,
  players = [],
  owner,
  epoch,
  confirmed,
  celebrate,
  frozen = false,
  tape,
  children,
  flash = false,
  bolt = false,
  proof = false,
  scanFailed,
  mode,
}: {
  m?: MarketView;
  session?: Session;
  players?: PlayerView[];
  epoch?: number;
  confirmed?: object;
  celebrate?: boolean;
  frozen?: boolean;
  owner?: string;
  tape?: Tape;
  children?: ReactNode;
  flash?: boolean;
  bolt?: boolean;
  proof?: boolean;
  scanFailed?: boolean;
  mode: string;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [stage, setStage] = useState<Stage>({
    width: window.innerWidth,
    height: 0,
    ground: 420,
    plot: empty,
    avoid: [],
  });
  const rows = useGardenPlayers(m, players);
  const specimens = m ? plants(m, rows, owner) : [];
  const result = m?.results.find((r) => r.seasonId === m.seasonId);
  const effect = celebrate
    ? win(
        result,
        rows.find((p) => p.owner === owner),
      )
    : undefined;
  const last = tape?.current?.points.at(-1);
  const tip =
    last && m?.phase === "live" ? stage.plot.x + (last.second * stage.plot.w) / 120 : undefined;
  const { beds, more } = layout(
    specimens,
    stage.width,
    stage.ground,
    stage.plot.y + stage.plot.h,
    stage.avoid,
    tip,
    { first: mode === "first", tag },
  );
  function tag(address: string) {
    return ownerLabel(session, address, owner, 5);
  }
  // Size the drawing from the same boxes as the live HTML. Observe the text
  // too: a late font or an extra line on the result can change the safe area.
  useLayoutEffect(() => {
    const scene = root.current;
    if (!scene || typeof ResizeObserver === "undefined") return;
    const plot = scene.querySelector(".roll");
    const avoid = Array.from(scene.querySelectorAll(".reading,.result,.welcome"));
    const measure = () => {
      const outer = scene.getBoundingClientRect();
      if (!outer.width || !outer.height) return;
      function bounds(el: Element): Box {
        const r = el.getBoundingClientRect();
        return { x: r.left - outer.left, y: r.top - outer.top, w: r.width, h: r.height };
      }
      const width = Math.round(outer.width),
        height = Math.round(outer.height);
      setStage({
        width,
        height,
        ground: height - (proof ? 22 : 44),
        plot: plot ? bounds(plot) : empty,
        avoid: avoid.map(bounds),
      });
    };
    const resize = new ResizeObserver(measure);
    resize.observe(scene);
    if (plot) resize.observe(plot);
    for (const el of avoid) resize.observe(el);
    measure();
    return () => resize.disconnect();
  }, [proof, mode]);
  return (
    <div ref={root} className="scene" data-mode={mode}>
      <Canvas
        {...{ stage, tape, flash, bolt, proof, frozen }}
        garden={{
          all: specimens,
          beds,
          season: m?.seasonId,
          epoch: m?.phase === "idle" ? undefined : epoch,
          owner,
          first: mode === "first",
          confirmed,
          win: effect,
        }}
      />
      {children}
      {!proof && (
        <Garden
          key={`${m?.seasonId}-${m?.phase === "idle"}`}
          settled={!!result}
          {...{ beds, more, stage, tag, scanFailed }}
        />
      )}
    </div>
  );
}

function Garden({
  settled,
  beds,
  more,
  stage,
  tag,
  scanFailed,
}: {
  settled: boolean;
  beds: Bed[];
  more: number;
  stage: Stage;
  tag: (address: string) => string;
  scanFailed?: boolean;
}) {
  const [chosen, setChosen] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const card = useRef<HTMLElement>(null);
  const active = beds.find(({ plant }) => plant.id === chosen)?.plant.id;

  function close() {
    trigger.current?.focus({ preventScroll: true });
    setChosen("");
  }

  useLayoutEffect(() => {
    if (!active) {
      setChosen("");
      return;
    }
    card.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    function outside(event: MouseEvent) {
      const target = event.target;
      if (
        target instanceof Node &&
        !trigger.current?.contains(target) &&
        !card.current?.contains(target)
      )
        setChosen("");
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") close();
    }
    document.addEventListener("click", outside, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("click", outside, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [active]);

  return (
    <section
      className="garden"
      aria-label={settled ? "Positions at settlement" : "Garden of open positions"}
    >
      {beds.map(({ plant, label, box }) => {
        const text = tag(plant.owner);
        const expanded = chosen === plant.id;
        return (
          <Fragment key={plant.id}>
            <button
              ref={expanded ? trigger : null}
              type="button"
              className={plant.own ? "plant own" : "plant"}
              style={{
                left: label.x,
                width: label.w,
                height: label.h + box.h,
                fontSize: labelSize(stage.width),
              }}
              aria-expanded={expanded}
              aria-controls={expanded ? "plant-details" : undefined}
              aria-label={`${text} · ${names[plant.side]} · ${format(plant.value)} DEW`}
              onClick={() => setChosen(expanded ? "" : plant.id)}
            >
              <span>
                <b>{text}</b>
              </span>
            </button>
            {expanded && (
              <aside
                ref={card}
                id="plant-details"
                className="specimen"
                style={ownerCard(stage, box)}
              >
                <button type="button" aria-label="Close plant details" onClick={close}>
                  ×
                </button>
                <b>
                  {text} · {names[plant.side]}
                </b>
                <span>
                  {format(plant.shares)}&nbsp;shares · {format(plant.value)}&nbsp;DEW
                </span>
                <div>
                  <span title={plant.owner}>{shortAddress(plant.owner)}</span>
                  <a href={explorer(plant.owner)} target="_blank" rel="noreferrer">
                    View owner ↗
                  </a>
                </div>
              </aside>
            )}
          </Fragment>
        );
      })}
      {more > 0 && <span className="more">+{more} more</span>}
      {scanFailed && <span className="gardenNote">Position scan delayed</span>}
    </section>
  );
}
