import type { MarketView, PlayerView } from "@volgarden/domain";
import { Fragment, type ReactNode, type RefObject, useLayoutEffect, useRef, useState } from "react";
import { renderer } from "./drawing";
import { type Bed, type Box, labelSize, layout, ownerCard, type Stage } from "./geometry";
import { format, names, type Observation, plants, shortAddress } from "./model";
import type { Session } from "./session";

export const explorer = (id: string) =>
  `https://explorer.solana.com/address/${encodeURIComponent(id)}?cluster=devnet`;
const empty = { x: 0, y: 0, w: 0, h: 0 };
type Tape = RefObject<Observation | undefined>;

function Canvas({
  stage,
  beds,
  tape,
  flash,
  bolt,
  proof,
}: {
  stage: Stage;
  beds: Bed[];
  tape?: Tape;
  flash: boolean;
  bolt: boolean;
  proof: boolean;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const invalidate = useRef<(changed: boolean) => void>(() => {});
  const current = useRef({ stage, beds, flash, bolt, proof });
  useLayoutEffect(() => {
    const old = current.current;
    const changed =
      old.stage !== stage ||
      old.flash !== flash ||
      old.bolt !== bolt ||
      old.beds.length !== beds.length ||
      beds.some(
        ({ plant }, i) =>
          plant.id !== old.beds[i].plant.id || plant.shares !== old.beds[i].plant.shares,
      );
    current.current = { stage, beds, flash, bolt, proof };
    invalidate.current(changed);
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
    let dirty = true;
    const active = () => visible && !document.hidden;
    const paint = () => {
      const view = tape?.current;
      if (!dirty && last === view) return;
      last = view;
      dirty = false;
      draw({ ...current.current, tape: view, reduced: motion.matches });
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
      dirty = true;
      if (!active()) return;
      if (motion.matches || proof) paint();
      else frame = requestAnimationFrame(tick);
    }
    invalidate.current = (changed) => {
      dirty ||= changed;
      if (active() && (motion.matches || proof)) paint();
    };
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      sync();
    });
    observer.observe(canvas);
    document.addEventListener("visibilitychange", sync);
    motion.addEventListener("change", sync);
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      observer.disconnect();
      motion.removeEventListener("change", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [tape, proof]);
  return <canvas ref={ref} />;
}

export function Scene({
  m,
  session,
  players = [],
  owner,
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
  const specimens = m ? plants(m, players, owner) : [];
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
    const bot = session?.bots.find((b) => b.owner === address);
    return owner === address ? "you" : bot ? `${bot.name} · bot` : `${address.slice(0, 5)}…`;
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
      <Canvas {...{ stage, beds, tape, flash, bolt, proof }} />
      {children}
      {!proof && (
        <Garden
          key={`${m?.seasonId}-${m?.phase === "idle"}`}
          {...{ beds, more, stage, tag, scanFailed }}
        />
      )}
    </div>
  );
}

function Garden({
  beds,
  more,
  stage,
  tag,
  scanFailed,
}: {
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
    <section className="garden" aria-label="Garden of open positions">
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
