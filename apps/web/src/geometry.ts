import type { Plant } from "./model";

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface Bed {
  plant: Plant;
  box: Box;
  label: Box;
  blooms: number;
}
export function flowerRadius(w: number, h: number, blooms: number) {
  return Math.min(w / (blooms > 3 ? 4.55 : blooms > 1 ? 3.5 : 2.85), h * 0.24);
}

export interface Stage {
  width: number;
  height: number;
  ground: number;
  plot: Box;
  avoid: Box[];
}

// Keep the card above the crown. Prefer the gap between readings when it
// contains the plant, otherwise lift the card above any text in its way.
export function ownerCard(
  { width, height, avoid }: Pick<Stage, "width" | "height" | "avoid">,
  box: Box,
) {
  const gap = 8;
  const w = Math.min(300, width - gap * 2);
  const center = box.x + box.w / 2;
  const edge = box.y - gap;
  // Two 44px touch targets plus padding and borders.
  const nearby = avoid.filter((b) => b.y < edge && b.y + b.h + gap > edge - 100);
  const start = Math.max(gap, ...nearby.filter((b) => b.x < center).map((b) => b.x + b.w + gap));
  const end = Math.min(width - gap, ...nearby.filter((b) => b.x >= center).map((b) => b.x - gap));
  const fits = start <= center && center <= end && end - start >= w;
  const left = Math.max(
    fits ? start : gap,
    Math.min(center - w / 2, (fits ? end : width - gap) - w),
  );
  const across = avoid.filter((b) => b.x < left + w && left < b.x + b.w);
  const base = Math.min(edge, ...across.filter((b) => nearby.includes(b)).map((b) => b.y - gap));
  const top = Math.max(gap, ...across.filter((b) => b.y < base).map((b) => b.y + b.h + gap));
  return { left, width: w, bottom: height - base, maxHeight: base - top };
}

// The longest moon rays reach 2.5 radii. Use the sky beside the welcome
// or result card, falling back to the space beneath a full-width card.
export function moonPosition({ width, ground, plot, avoid }: Stage) {
  let top = plot.y + plot.h;
  let left = avoid[0] ? avoid[0].x + avoid[0].w : 0;
  let right = avoid[1]?.x ?? width;
  if (right - left < 60) {
    top = Math.max(top, ...avoid.map((b) => b.y + b.h));
    left = 0;
    right = width;
  }
  const r = Math.max(
    0,
    Math.min(width < 700 ? 26 : 44, (ground - top - 8) / 5, (right - left - 8) / 5),
  );
  return { x: (left + right) / 2, y: top + Math.max(2.5 * r + 4, (ground - top) * 0.35), r };
}

// IBM Plex Mono advances by 0.6em. Each label also needs 0.5em of
// padding, a pixel on each side and a rounded-up slot.
export function labelSize(width: number) {
  return width <= 720 ? 11 : width <= 900 ? 12 : Math.min(14, Math.max(11, width / 100));
}

// Reserve a full-height slot for each label, then distribute spare room to the larger bushes.
export function layout(
  all: Plant[],
  width: number,
  ground: number,
  plotBottom: number,
  avoid: Box[],
  tip?: number,
  { first = false, tag }: { first?: boolean; tag?: (address: string) => string } = {},
) {
  const phone = width < 700;
  const margin = phone ? 6 : 20;
  const visible = all
    .slice()
    .sort((a, b) => (!first && Number(b.own) - Number(a.own)) || Number(b.shares - a.shares))
    .slice(0, first || phone ? 4 : 8);
  const largest = Number(visible[0]?.shares ?? 0n) / 1e6;
  function minSlot(plant: Plant) {
    const length = tag?.(plant.owner).length ?? 6;
    return Math.max(46, Math.ceil(labelSize(width) * (0.6 * length + 0.5)) + 3);
  }
  const required = () => visible.reduce((sum, plant) => sum + minSlot(plant), 0);
  const end = () => width - margin - (!first && all.length > visible.length ? 62 : 0);
  while (visible.length && required() > end() - margin) visible.pop();
  const more = first ? 0 : all.length - visible.length;
  // The keyboard also traverses the garden from Calm to Storm.
  const row = visible.sort((a, b) =>
    a.side === b.side
      ? Number(a.shares - b.shares) * (phone && a.side === "storm" ? -1 : 1)
      : a.side === "calm"
        ? -1
        : 1,
  );
  let left = margin,
    right = end();
  if (width >= 900) {
    const start = Math.max(
      margin,
      ...avoid.filter((b) => b.x < width / 2).map((b) => b.x + b.w + 8),
    );
    const stop = Math.min(right, ...avoid.filter((b) => b.x >= width / 2).map((b) => b.x - 8));
    if (stop - start >= required()) {
      left = start;
      right = stop;
    }
  }
  const prepared = row.map((plant) => {
    const shares = Number(plant.shares) / 1e6;
    const storm = plant.side === "storm";
    const blooms = storm
      ? Math.min(phone ? 3 : 5, Math.ceil(shares / 150))
      : Math.min(4, 1 + Math.ceil(shares / 60));
    const weight = storm ? 1 + 0.48 * (blooms - 1) : 0.82;
    return { plant, shares, storm, blooms, weight };
  });
  const extra = right - left - required();
  const total = prepared.reduce((sum, b) => sum + b.weight, 0);
  let edge = left;
  const beds: Bed[] = prepared.map(({ plant, shares, storm, blooms, weight }) => {
    const start = Math.round(edge);
    edge += minSlot(plant) + (extra * weight) / total;
    const slot = Math.round(edge) - start;
    const label = { x: start + 1, y: ground, w: slot - 2, h: 44 };
    let w = Math.min(slot - 2, storm ? 150 + 50 * blooms : first ? 260 : 180);
    let x = Math.floor(start + (slot - w) / 2);
    // A tall flower can grow in the space between the phone's readings.
    if (phone && storm && avoid.length === 2) {
      const a = Math.max(x, Math.ceil(avoid[0].x + avoid[0].w) + 1);
      const b = Math.min(x + w, Math.floor(avoid[1].x) - 1);
      if (b - a >= 60) {
        x = a;
        w = b - a;
      }
    }
    // Only the still empty part of the sky can contain petals.
    const extraSky = !first && width >= 900 && storm && tip !== undefined && x > tip + 24 ? 92 : 0;
    const top = Math.max(
      plotBottom + 3 - extraSky,
      ...avoid.filter((b) => b.x < x + w && x < b.x + b.w).map((b) => Math.ceil(b.y + b.h) + 4),
    );
    const growth = storm
      ? 0.3 + Math.min(0.24, shares / 2600) + (plant.own ? 0.08 : 0)
      : 0.2 + Math.min(0.13, shares / 1200);
    const desired = first
      ? ground * (storm ? 0.62 : 0.38) * (0.7 + (0.3 * shares) / largest)
      : ground * growth * (phone ? 0.65 : 1) +
        (storm ? (50 + Math.min(28, shares / 22)) * (phone ? 0.56 : 1) : 12);
    const h = Math.max(1, Math.floor(Math.min(ground - top, desired, w * (storm ? 2.35 : 1.55))));
    return { plant, box: { x, y: ground - h, w, h }, label, blooms };
  });
  return { beds, more };
}
