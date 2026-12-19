import {
  hasPosition,
  type PlayerView,
  positionValue,
  type SeasonResultView,
} from "@volgarden/domain";
import { type Bed, type Box, flowerRadius } from "./geometry";
import { type Plant, seasonProfit } from "./model";

export function win(result?: SeasonResultView, player?: PlayerView) {
  if (
    !result ||
    result.void ||
    !player ||
    result.seasonId !== player.seasonId ||
    !hasPosition(player)
  )
    return;
  if (seasonProfit(player, positionValue(player, result.stormPpm)) <= 0n) return;
  return player.storm && player.calm ? "both" : player.storm ? "storm" : "calm";
}

export interface GardenView {
  season?: bigint;
  owner?: string;
  first?: boolean;
  // All positions, including any below the display cut. Entering the top
  // eight alone isn't evidence that someone bought shares.
  all: Plant[];
  beds: Bed[];
  epoch?: number;
  confirmed?: object;
  win?: ReturnType<typeof win>;
}

export interface MovingBed extends Bed {
  growth?: number[];
  opening?: number;
  radius?: number;
  // Keep the raster at its destination size throughout a transition.
  target?: Box;
}

const clamp = (x: number) => Math.max(0, Math.min(1, x));
const ease = (x: number) => 1 - (1 - clamp(x)) ** 3;
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const parts = (bed: Bed) => bed.blooms + (bed.plant.side === "calm" ? 2 : 0);

interface Change {
  from: MovingBed;
  to: Bed;
  start: number;
  kind: "buy" | "sell" | "move" | "remove";
  glide?: { from: Bed; start: number };
}

function differentLayout(a: Bed, b: Bed) {
  return (
    a.box.x !== b.box.x ||
    a.box.w !== b.box.w ||
    a.box.h !== b.box.h ||
    a.label.x !== b.label.x ||
    a.label.w !== b.label.w
  );
}

function end(change: Change) {
  return Math.max(
    change.start + (change.kind === "buy" ? 900 : 400),
    (change.glide?.start ?? change.start) + 400,
  );
}

function interpolate(change: Change, now: number): MovingBed {
  const { from, to, start, kind, glide } = change;
  if (now >= end(change)) return to;
  const origin = glide?.from ?? from;
  const slide = ease((now - (glide?.start ?? start)) / 400);
  const t = clamp((now - start) / (kind === "buy" ? 900 : 400));
  const size = ease(t);
  const a = origin.box,
    b = to.box;
  const w = mix(a.w, b.w, slide);
  const h = mix(a.h, b.h, glide ? slide : size);
  const box = {
    x: mix(a.x + a.w / 2, b.x + b.w / 2, slide) - w / 2,
    y: mix(a.y + a.h, b.y + b.h, slide) - h,
    w,
    h,
  };
  const label = {
    ...to.label,
    x: mix(origin.label.x, to.label.x, slide),
    w: mix(origin.label.w, to.label.w, slide),
  };
  const bed: MovingBed = { ...to, box, label, target: kind === "remove" ? a : b };
  if (kind === "move" || t === 1) return bed;
  if (kind === "remove") {
    bed.growth = from.growth;
    return bed;
  }

  if (to.plant.side === "storm") {
    bed.radius = mix(
      from.radius ?? flowerRadius(from.box.w, from.box.h, from.blooms),
      flowerRadius(b.w, b.h, to.blooms),
      size,
    );
  }
  const count = Math.max(parts(from), parts(to));
  bed.blooms = Math.max(from.blooms, to.blooms);
  const existing = from.growth?.slice() ?? Array<number>(parts(from)).fill(1);
  // New arms go below the top pad. Keep that pad fully grown.
  if (to.plant.side === "calm" && parts(to) > existing.length) {
    existing.splice(-1, 0, ...Array<number>(parts(to) - existing.length).fill(0));
  }
  const first = existing.findIndex((v) => v < 1);
  const added = first === -1 ? existing.length : first;
  const stagger = to.plant.side === "calm" ? 0.72 : 0.24;
  bed.growth = Array.from({ length: count }, (_, i) => {
    const initial = existing[i] ?? 0;
    const removed = to.plant.side === "calm" ? i >= parts(to) - 1 && i < count - 1 : i >= parts(to);
    if (removed) return initial * (1 - size);
    if (initial === 1) return 1;
    const delay = (stagger * Math.max(0, i - added)) / Math.max(1, count - added - 1);
    const duration = count - added > 1 ? 1 - stagger : 1;
    const progress = clamp((t - delay) / duration);
    return mix(initial, 1, to.plant.side === "calm" ? ease(progress) : progress);
  });
  // Within a size bracket a fresh whorl opens over the existing crown.
  if (kind === "buy" && added === count) bed.opening = t;
  return bed;
}

export function gardenMotion() {
  let previous: GardenView | undefined;
  let last = -Infinity;
  let wonAt = -Infinity;
  let wonSeason: bigint | undefined;
  const changes = new Map<string, Change>();

  function frame(now: number) {
    const beds: MovingBed[] = [];
    for (const bed of previous?.beds ?? []) {
      const change = changes.get(bed.plant.id);
      if (change) beds.push(interpolate(change, now));
      else beds.push(bed);
    }
    for (const [id, change] of changes) {
      if (now >= end(change)) changes.delete(id);
      else if (change.kind === "remove") beds.push(interpolate(change, now));
    }
    const effect = previous?.win;
    const petals = effect && effect !== "calm" ? clamp((now - wonAt) / 3000) : 0;
    const flowers = effect && effect !== "storm" ? clamp((now - wonAt) / 1100) : 0;
    const active = changes.size > 0 || (!!effect && (effect === "calm" ? flowers : petals) < 1);
    return { beds, active, petals, flowers };
  }

  function update(next: GardenView, now: number, snap = false) {
    const old = previous;
    const reset = snap || !old || now - last > 3500;
    const same = old?.season === next.season;
    const continuous = same && old?.epoch !== undefined && old.epoch === next.epoch;
    const trade = next.confirmed && next.confirmed !== old?.confirmed;
    const prior = new Map(frame(now).beds.map((b) => [b.plant.id, b]));
    previous = next;
    last = now;
    if (reset || !same) {
      changes.clear();
      wonAt = -Infinity;
    }
    if (next.win && next.season !== wonSeason) {
      wonSeason = next.season;
      wonAt = reset ? -Infinity : now;
    }
    if (reset) return;
    const animate = (p: Plant) => continuous || (p.own && trade);
    const before = new Map(same ? old.all.map((p) => [p.id, p.shares]) : []);
    const after = new Map(next.all.map((p) => [p.id, p.shares]));
    const moved =
      next.all.some((p) => animate(p) && before.get(p.id) !== p.shares) ||
      old.all.some((p) => animate(p) && !after.has(p.id));
    for (const bed of next.beds) {
      const { id, shares } = bed.plant;
      const from = same ? prior.get(id) : undefined;
      const held = before.get(id) ?? 0n;
      const changed = shares !== held;
      if (changed && animate(bed.plant)) {
        const start = from ?? { ...bed, growth: Array<number>(parts(bed)).fill(0) };
        changes.set(id, { from: start, to: bed, start: now, kind: shares > held ? "buy" : "sell" });
      } else if (changed || !from) {
        changes.delete(id);
      } else {
        const current = changes.get(id);
        if (current) {
          if (moved && differentLayout(current.to, bed)) current.glide = { from, start: now };
          current.to = bed;
        } else if (moved && differentLayout(from, bed))
          changes.set(id, { from, to: bed, start: now, kind: "move" });
      }
      prior.delete(id);
    }
    for (const [id, from] of prior) {
      if (same && animate(from.plant) && !after.has(id)) {
        if (changes.get(id)?.kind === "remove") continue;
        const box = { x: from.box.x + from.box.w / 2, y: from.box.y + from.box.h, w: 0, h: 0 };
        changes.set(id, { from, to: { ...from, box }, start: now, kind: "remove" });
      } else changes.delete(id);
    }
  }
  return { update, frame };
}
