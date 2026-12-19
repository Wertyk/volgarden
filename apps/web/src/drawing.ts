import { type MarketView, SEASON_SECONDS, TRADE_SECONDS } from "@volgarden/domain";
import type { MovingBed } from "./garden";
import { flowerRadius, moonPosition, type Stage } from "./geometry";
import { type Observation, plate, voidPending } from "./model";

type Pen = CanvasRenderingContext2D;

// Linear near zero, logarithmic for large moves. The same fixed scale draws
// the history, the first live tick and the pen without rescaling earlier ink.
export function deflection(move: number) {
  const height = Math.asinh(move * 60000);
  return height / Math.hypot(4, height);
}

export function drawingSecond(m: MarketView, reduced: boolean) {
  if (voidPending(m)) return null;
  if (m.phase !== "drawing" && (m.phase !== "live" || m.lastAt < m.openedAt + SEASON_SECONDS))
    return null;
  const first = Number(TRADE_SECONDS);
  const last = Number(SEASON_SECONDS) - 1;
  // The meter keeps ticking after seasonSamples stops. A frozen feed stops
  // this sweep too. Only the callback can place the actual bell.
  const sweep = reduced ? 0 : Math.cos(TAU * (Number(m.meter.samples % 24n) / 24));
  return Math.round((first + last - (last - first) * sweep) / 2);
}

export function stormStrength(ratio: number) {
  const t = Math.max(0, Math.min(1, (ratio - 0.53) / 0.76));
  return t * t * (3 - 2 * t);
}

const TAU = Math.PI * 2;
const NIGHT = {
  bg: "#0e131a",
  deep: "#090d12",
  line: "#ece3cc",
  rain: "#a9c4e6",
  petal: "#e4502a",
  petal2: "#f4794c",
  vein: "#5c160b",
  glint: "#ffd9ad",
  leaf: "#3d5238",
  leafLine: "#b9cf95",
  pad: "#48633c",
  padLine: "#cfe0a6",
  heart: "#f2b84e",
  bolt: "#fff8e6",
  trace: "#fff4d8",
};
const PAPER = {
  bg: "#f8f1df",
  deep: "#efe6cf",
  line: "#1c1f19",
  rain: "#2c4d8f",
  petal: "#c93d1c",
  petal2: "#e8643a",
  vein: "#4a1207",
  glint: "#ffe9c8",
  leaf: "#7d8f5a",
  leafLine: "#1f2a17",
  pad: "#8a9a5c",
  padLine: "#26331a",
  heart: "#eeb454",
  bolt: "#14160f",
  trace: "#14160f",
};
type Palette = typeof NIGHT;
function rnd(seed: number) {
  let x = seed >>> 0;
  return () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return x / 4294967296;
  };
}
function seg(c: Pen, x: number, y: number, u: number, v: number) {
  c.beginPath();
  c.moveTo(x, y);
  c.lineTo(u, v);
  c.stroke();
}

// One billow of an engraved cloud: solid ground, then burin arcs on the lit side.
function billow(
  c: Pen,
  p: Palette,
  x: number,
  y: number,
  r: number,
  rand: () => number,
  light: number,
) {
  c.globalAlpha = 1;
  c.fillStyle = p.bg;
  c.beginPath();
  c.arc(x, y, r, 0, TAU);
  c.fill();
  c.strokeStyle = p.line;
  const gap = 3.1;
  for (let k = 0; k * gap < r * 0.86; k++) {
    const q = r - k * gap;
    const fade = 1 - (k * gap) / (r * 0.9);
    c.lineWidth = 0.45 + 1.15 * fade;
    c.globalAlpha = light * (0.16 + 0.8 * fade * fade);
    let a = Math.PI * (0.98 + 0.1 * rand()) + k * 0.035;
    const end = Math.PI * (1.83 + 0.1 * rand()) - k * 0.075;
    c.beginPath();
    while (a < end) {
      const len = (14 + rand() * 46 * fade) / q;
      c.moveTo(x + Math.cos(a) * q, y + Math.sin(a) * q);
      c.arc(x, y, q, a, Math.min(end, a + len));
      a += len + (1.5 + rand() * 7 * (1.15 - fade)) / q;
    }
    c.stroke();
  }
}
function cloud(c: Pen, p: Palette, x: number, y: number, w: number, seed: number, light: number) {
  const rand = rnd(seed);
  const n = 6 + Math.round(w / 90);
  const list = [];
  for (let i = 0; i < n; i++) {
    const u = i / (n - 1);
    const arch = Math.sin(Math.PI * u);
    list.push([
      x + (u - 0.5) * w,
      y - arch * w * 0.11 * (0.7 + rand() * 0.6),
      w * (0.075 + 0.075 * arch) * (0.75 + rand() * 0.5),
    ]);
  }
  for (let i = 0; i < n; i++) {
    const u = rand();
    list.push([
      x + (u - 0.5) * w * 0.8,
      y + w * 0.02 - rand() * w * 0.05,
      w * (0.07 + 0.05 * rand()),
    ]);
  }
  list.sort((a, b) => a[1] - a[2] * 0.2 - (b[1] - b[2] * 0.2));
  for (const [a, b, r] of list) billow(c, p, a, b, r, rand, light);
  // flat base in long horizontal cuts
  const base = y + w * 0.055;
  c.fillStyle = p.bg;
  c.globalAlpha = 1;
  c.beginPath();
  c.ellipse(x, base + w * 0.045, w * 0.53, w * 0.062, 0, 0, TAU);
  c.fill();
  c.strokeStyle = p.line;
  for (let j = 0; j < w * 0.022; j++) {
    const yy = base + j * 3.6;
    const half = w * 0.5 * Math.sqrt(Math.max(0, 1 - (j / (w * 0.024)) ** 2));
    let a = x - half;
    while (a < x + half) {
      const len = 16 + rand() * 70;
      c.lineWidth = 0.5 + rand() * 0.6;
      c.globalAlpha = light * (0.5 - j * 0.02) * (0.4 + rand() * 0.6);
      seg(c, a, yy, Math.min(x + half, a + len), yy + (rand() - 0.5));
      a += len + 5 + rand() * 26;
    }
  }
}
function moon(c: Pen, p: Palette, x: number, y: number, r: number, a: number) {
  c.strokeStyle = p.line;
  c.globalAlpha = a;
  for (let i = 0; i < 96; i++) {
    const g = (i / 96) * TAU;
    const o = r * (i % 4 === 0 ? 2.5 : i % 2 ? 1.5 : 1.95);
    c.lineWidth = i % 4 === 0 ? 1.1 : 0.7;
    seg(
      c,
      x + Math.cos(g) * r * 1.22,
      y + Math.sin(g) * r * 1.22,
      x + Math.cos(g) * o,
      y + Math.sin(g) * o,
    );
  }
  c.fillStyle = p.line;
  c.beginPath();
  c.arc(x, y, r, 0, TAU);
  c.fill();
  c.save();
  c.clip();
  c.strokeStyle = p.bg;
  for (let i = -r; i < r; i += 3) {
    c.lineWidth = 0.4 + 1.5 * Math.max(0, (i + r * 0.2) / r);
    seg(c, x - r, y + i, x + r, y + i - r * 0.35);
  }
  c.restore();
}
function hills(c: Pen, p: Palette, w: number, g: number, seed: number, amp: number) {
  for (let j = 0; j < 4; j++) {
    const rand = rnd(seed + j * 77);
    const top = amp * (1 - j * 0.23);
    const f = (x: number) =>
      g -
      top *
        (0.58 +
          0.2 * Math.cos(x / (210 - j * 22) + j * 1.9 + seed) +
          0.13 * Math.cos(x / (87 - j * 9) + j) +
          0.05 * Math.sin(x / 31 + j * 3));
    c.globalAlpha = 1;
    c.fillStyle = p.bg;
    c.beginPath();
    c.moveTo(0, g + 2);
    for (let x = 0; x <= w + 4; x += 4) c.lineTo(x, f(x));
    c.lineTo(w + 4, g + 2);
    c.fill();
    c.strokeStyle = p.line;
    c.lineWidth = 0.9;
    c.globalAlpha = 0.34 + j * 0.1;
    c.beginPath();
    for (let x = 0; x <= w + 4; x += 4) c.lineTo(x, f(x) + rand() * 1.4);
    c.stroke();
    for (let x = 0; x < w; x += 2.4 + rand() * 4) {
      const y = f(x),
        slope = f(x + 6) - y;
      c.lineWidth = 0.5 + rand() * 0.5;
      c.globalAlpha = (slope > 0 ? 0.42 : 0.13) * (0.6 + j * 0.13);
      const l = 8 + rand() * (slope > 0 ? 34 : 14);
      c.beginPath();
      c.moveTo(x, y + 2);
      c.quadraticCurveTo(x - l * 0.2, y + l * 0.55, x - l * 0.75, y + l);
      c.stroke();
      if (j === 1 && Math.cos(x / 96 + 1) > 0.45 && rand() > 0.35) {
        const s = 7 + rand() * 20;
        c.globalAlpha = 0.62;
        c.lineWidth = 0.9;
        seg(c, x, y + 2, x, y - s);
        for (let q = 0; q < 8; q++) {
          const k = q / 8;
          seg(
            c,
            x - s * 0.26 * (1 - k),
            y - s * k * 0.95 + 2,
            x + s * 0.24 * (1 - k),
            y - s * k * 0.95,
          );
        }
      }
    }
  }
}
function turf(c: Pen, p: Palette, w: number, g: number, h: number, seed: number) {
  const rand = rnd(seed);
  c.globalAlpha = 1;
  c.fillStyle = p.bg;
  c.fillRect(0, g, w, h - g);
  c.strokeStyle = p.line;
  c.lineWidth = 1.4;
  c.globalAlpha = 0.9;
  c.beginPath();
  for (let x = 0; x <= w; x += 6) c.lineTo(x, g + (rand() - 0.5) * 1.6);
  c.stroke();
  for (let y = g + 4, k = 0; y < h; y += 4 + k * 0.34, k++) {
    let x = -rand() * 40;
    while (x < w) {
      const l = 10 + rand() * 70;
      c.globalAlpha = Math.max(0, 0.5 - k * 0.028) * (0.5 + rand() * 0.5);
      c.lineWidth = 0.5 + rand() * 0.8;
      seg(c, x, y, x + l, y + (rand() - 0.5) * 2);
      x += l + 6 + rand() * 40;
    }
  }
}
function grass(
  c: Pen,
  p: Palette,
  w: number,
  g: number,
  seed: number,
  tall: number,
  density: number,
) {
  const rand = rnd(seed);
  c.strokeStyle = p.leafLine;
  for (let x = -6; x < w + 6; x += density * (0.4 + rand())) {
    const s = 5 + rand() ** 3 * tall;
    const b = (rand() - 0.5) * s * 0.7;
    c.lineWidth = 0.6 + rand() * 0.9;
    c.globalAlpha = 0.35 + rand() * 0.5;
    c.beginPath();
    c.moveTo(x, g + 2);
    c.quadraticCurveTo(x, g - s * 0.6, x + b, g - s);
    c.stroke();
    if (s > tall * 0.62) {
      for (let q = 0; q < 7; q++) {
        const k = 0.5 + q * 0.07;
        seg(c, x + b * k * k, g - s * k, x + b * k * k + (q % 2 ? 4 : -4), g - s * k - 5);
      }
    }
  }
}
function leafAt(c: Pen, p: Palette, x: number, y: number, dir: number, s: number, tilt: number) {
  c.save();
  c.translate(x, y);
  c.rotate(tilt);
  c.scale(dir, 1);
  const L = new Path2D(
    "M0 0 C" +
      [
        s * 0.1,
        -s * 0.42,
        s * 0.62,
        -s * 0.56,
        s,
        -s * 0.42,
        s * 0.78,
        -s * 0.04,
        s * 0.36,
        s * 0.12,
        0,
        0,
      ]
        .map((n) => n.toFixed(1))
        .join(" ") +
      "Z",
  );
  c.globalAlpha = 1;
  c.fillStyle = p.leaf;
  c.fill(L);
  c.strokeStyle = p.leafLine;
  c.lineWidth = 1.1;
  c.stroke(L);
  c.beginPath();
  c.moveTo(0, 0);
  c.quadraticCurveTo(s * 0.42, -s * 0.2, s * 0.97, -s * 0.41);
  c.stroke();
  c.save();
  c.clip(L);
  c.lineWidth = 0.75;
  for (let i = 1; i < 13; i++) {
    const t = i / 13,
      mx = s * 0.97 * t,
      my = -s * 0.41 * t ** 1.15;
    c.globalAlpha = 0.85;
    seg(c, mx, my, mx + s * 0.16, my - s * 0.26);
    c.globalAlpha = 0.5;
    seg(c, mx, my, mx + s * 0.2, my + s * 0.12);
  }
  c.restore();
  c.restore();
}
interface Tip {
  x: number;
  y: number;
  r: number;
}

interface Cut {
  index: number;
  kind: "stem" | "leaf" | "flower" | "pad";
  x: number;
  y: number;
  radius: number;
  draw: (c: Pen) => void;
}

interface Engraving {
  cuts: Cut[];
  tips: Tip[];
}

function poppy(
  art: Engraving,
  index: number,
  p: Palette,
  x: number,
  g: number,
  h: number,
  lean: number,
  open: number,
  seed: number,
  r: number,
) {
  const rand = rnd(seed);
  const hx = x + lean * h,
    hy = g - h * (1 - 0.35 * lean * lean);
  const at = (t: number) => [
    (1 - t) * (1 - t) * x + 2 * (1 - t) * t * (x + lean * h * 0.12) + t * t * hx,
    (1 - t) * (1 - t) * g + 2 * (1 - t) * t * (g - h * 0.62) + t * t * hy,
  ];
  const tip = { x: hx, y: hy, r };
  art.tips[index] = tip;
  art.cuts.push({
    index,
    kind: "stem",
    x,
    y: g,
    radius: Math.abs(hx - x) + r * 0.1 + 3,
    draw(c) {
      c.globalAlpha = 1;
      c.lineCap = "round";
      for (const [lw, col] of [
        [r * 0.13 + 2, p.leafLine],
        [Math.max(0.5, r * 0.13 - 0.6), p.leaf],
      ] as const) {
        c.strokeStyle = col;
        c.lineWidth = lw;
        c.beginPath();
        c.moveTo(x, g);
        c.quadraticCurveTo(x + lean * h * 0.12, g - h * 0.62, hx, hy);
        c.stroke();
      }
    },
  });
  for (let j = 0; j < 4; j++) {
    const [lx, ly] = at(0.1 + j * 0.17);
    const length = r * (1.12 - j * 0.15) * (0.85 + rand() * 0.3);
    const tilt = -0.1 + rand() * 0.3;
    art.cuts.push({
      index,
      kind: "leaf",
      x: lx,
      y: ly,
      radius: length * 1.15 + 2,
      draw: (c) => leafAt(c, p, lx, ly, j % 2 ? 1 : -1, length, tilt),
    });
  }
  art.cuts.push({
    index,
    kind: "flower",
    x: hx,
    y: hy,
    radius: r * 1.2 + 2,
    draw: (c) => blossom(c, p, hx, hy, lean, open, rand, r),
  });
}

function blossom(
  c: Pen,
  p: Palette,
  hx: number,
  hy: number,
  lean: number,
  open: number,
  rand: () => number,
  r: number,
) {
  c.save();
  c.translate(hx, hy);
  c.rotate(lean * 1.15);
  c.scale(1, 0.8 + 0.12 * open);
  for (let ring = 0; ring < 2; ring++) {
    const n = ring ? 6 : 9,
      R = r * (ring ? 0.7 : 1) * (0.72 + 0.28 * open);
    for (let j = 0; j < n; j++) {
      c.save();
      c.rotate((j / n) * TAU + ring * 0.33 + (rand() - 0.5) * 0.12);
      const k = 0.9 + rand() * 0.2,
        W = R * (ring ? 0.5 : 0.45);
      const P = new Path2D(
        "M0 0 C" +
          [-W * 0.5, -R * 0.2, -W * 1.15, -R * 0.72 * k, -W * 0.5, -R * 0.97 * k]
            .map((v) => v.toFixed(1))
            .join(" ") +
          " Q" +
          [-W * 0.2, -R * 1.06 * k, 0, -R * 0.95 * k].map((v) => v.toFixed(1)).join(" ") +
          " Q" +
          [W * 0.25, -R * 1.08 * k, W * 0.55, -R * 0.95 * k].map((v) => v.toFixed(1)).join(" ") +
          " C" +
          [W * 1.15, -R * 0.7 * k, W * 0.5, -R * 0.2, 0, 0].map((v) => v.toFixed(1)).join(" ") +
          "Z",
      );
      c.globalAlpha = 1;
      c.fillStyle = (j + ring) % 3 ? p.petal : p.petal2;
      c.fill(P);
      c.strokeStyle = p.vein;
      c.lineWidth = 1.1;
      c.stroke(P);
      c.save();
      c.clip(P);
      for (let i = -6; i <= 6; i++) {
        const e = i / 6;
        c.lineWidth = 0.8;
        c.strokeStyle = i % 3 === 0 ? p.glint : p.vein;
        c.globalAlpha = i % 3 === 0 ? 0.85 : 0.62;
        const from = 0.2 + rand() * 0.14,
          to = 0.62 + rand() * 0.34;
        c.beginPath();
        c.moveTo(e * W * 0.35 * from * 2, -R * from);
        c.quadraticCurveTo(e * W * 1.05, -R * (from + to) * 0.52, e * W * 0.92, -R * to);
        c.stroke();
      }
      c.restore();
      c.restore();
    }
  }
  c.globalAlpha = 1;
  c.fillStyle = p.heart;
  c.strokeStyle = p.vein;
  c.lineWidth = 1.1;
  c.beginPath();
  c.arc(0, 0, r * 0.2, 0, TAU);
  c.fill();
  c.stroke();
  c.fillStyle = p.vein;
  for (let i = 0; i < 42; i++) {
    const a = i * 2.4,
      q = Math.sqrt(i / 42) * r * 0.17;
    c.beginPath();
    c.arc(Math.cos(a) * q, Math.sin(a) * q, Math.max(0.6, r * 0.013), 0, TAU);
    c.fill();
  }
  c.strokeStyle = p.heart;
  c.lineWidth = 1;
  for (let i = 0; i < 26; i++) {
    const a = (i / 26) * TAU;
    seg(
      c,
      Math.cos(a) * r * 0.22,
      Math.sin(a) * r * 0.22,
      Math.cos(a) * r * (0.3 + (i % 3) * 0.03),
      Math.sin(a) * r * (0.3 + (i % 3) * 0.03),
    );
  }
  c.restore();
}
function cactus(
  art: Engraving,
  p: Palette,
  x: number,
  g: number,
  h: number,
  lean: number,
  seed: number,
  arms: number,
) {
  const rand = rnd(seed);
  const tilt = lean * 0.35;
  const pad = (px: number, py: number, len: number, ang: number, wid: number) => {
    const index = art.tips.length;
    const baseX = x + px * Math.cos(tilt) - py * Math.sin(tilt);
    const baseY = g + px * Math.sin(tilt) + py * Math.cos(tilt);
    const angle = ang + tilt;
    art.tips.push({
      x: baseX + Math.sin(angle) * len,
      y: baseY - Math.cos(angle) * len,
      r: wid * 0.92,
    });
    art.cuts.push({
      index,
      kind: "pad",
      x: baseX,
      y: baseY,
      radius: len + wid + 6,
      draw(c) {
        c.save();
        c.translate(baseX, baseY);
        c.rotate(angle);
        const E = new Path2D();
        E.ellipse(0, -len / 2, wid, len / 2, 0, 0, TAU);
        c.globalAlpha = 1;
        c.fillStyle = p.pad;
        c.fill(E);
        c.save();
        c.clip(E);
        for (let i = -7; i <= 7; i++) {
          const e = i / 7;
          c.strokeStyle = e > 0.1 ? p.bg : p.padLine;
          c.globalAlpha = e > 0.1 ? 0.75 : 0.8;
          c.lineWidth = e > 0.1 ? 1.5 : 0.9;
          c.beginPath();
          c.moveTo(e * wid * 0.25, 0);
          c.quadraticCurveTo(e * wid * 2, -len * 0.5, e * wid * 0.25, -len);
          c.stroke();
        }
        c.restore();
        c.globalAlpha = 1;
        c.strokeStyle = p.padLine;
        c.lineWidth = 1.3;
        c.stroke(E);
        c.lineWidth = 0.9;
        for (let i = 0; i < len / 7; i++) {
          const t = (i + 0.6) / (len / 7 + 0.4),
            s = ((i % 3) - 1) * wid * Math.sin(t * Math.PI) * 0.72;
          for (let q = -1; q <= 1; q++)
            seg(c, s, -len * t, s + q * 4.4, -len * t - 5 + Math.abs(q) * 2);
        }
        c.restore();
        if (index === arms + 1) {
          c.save();
          c.translate(x, g);
          c.rotate(tilt);
          bud(c, p, h);
          c.restore();
        }
      },
    });
  };
  const w = h * 0.135;
  pad(0, 3, h * 0.62, 0, w);
  for (let i = 0; i < arms; i++) {
    const d = i % 2 ? -1 : 1;
    pad(
      d * w * 0.62,
      -h * (0.24 + 0.1 * i),
      h * (0.34 + rand() * 0.12),
      d * (0.5 + rand() * 0.3),
      w * 0.74,
    );
  }
  pad(0, -h * 0.52, h * 0.48, (rand() - 0.5) * 0.3, w * 0.86);
}
function bud(c: Pen, p: Palette, h: number) {
  c.globalAlpha = 1;
  for (let i = -1; i <= 1; i++) {
    c.fillStyle = p.petal2;
    c.strokeStyle = p.vein;
    c.lineWidth = 1;
    c.beginPath();
    c.ellipse(i * h * 0.03, -h * 1.02 + Math.abs(i) * 4, h * 0.024, h * 0.045, i * 0.5, 0, TAU);
    c.fill();
    c.stroke();
  }
}
function jag(x0: number, y0: number, x1: number, y1: number, rand: () => number, rough: number) {
  let pts = [
    [x0, y0],
    [x1, y1],
  ];
  let d = rough;
  while (pts.length < 65) {
    const out = [];
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i],
        b = pts[i + 1];
      out.push(a, [
        (a[0] + b[0]) / 2 + (rand() - 0.5) * d,
        (a[1] + b[1]) / 2 + (rand() - 0.5) * d * 0.4,
      ]);
    }
    out.push(pts[pts.length - 1]);
    pts = out;
    d *= 0.56;
  }
  return pts;
}
function strike(
  c: Pen,
  p: Palette,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  seed: number,
  size: number,
) {
  const rand = rnd(seed),
    main = jag(x0, y0, x1, y1, rand, size * 0.34);
  c.strokeStyle = p.bolt;
  c.lineCap = "butt";
  // engraved glow: short cuts thrown off the bolt
  for (let i = 0; i < main.length; i += 1)
    for (let q = 0; q < 5; q++) {
      const [x, y] = main[i],
        a = rand() * TAU,
        from = 12 + rand() * 20,
        l = 10 + rand() * size * 0.13;
      c.globalAlpha = 0.16 + rand() * 0.4;
      c.lineWidth = 0.6 + rand() * 0.8;
      seg(
        c,
        x + Math.cos(a) * from,
        y + Math.sin(a) * from,
        x + Math.cos(a) * (from + l),
        y + Math.sin(a) * (from + l),
      );
    }
  const draw = (pts: number[][], w0: number, w1: number) => {
    c.globalAlpha = 1;
    c.lineJoin = "miter";
    for (let i = 0; i < pts.length - 1; i++) {
      c.lineWidth = w0 + ((w1 - w0) * i) / pts.length;
      c.beginPath();
      c.moveTo(pts[i][0], pts[i][1]);
      c.lineTo(pts[i + 1][0], pts[i + 1][1]);
      c.stroke();
    }
  };
  c.lineCap = "round";
  for (let b = 0; b < 5; b++) {
    const s = main[8 + Math.floor(rand() * 40)],
      dir = rand() > 0.5 ? 1 : -1;
    draw(
      jag(
        s[0],
        s[1],
        s[0] + dir * size * (0.14 + rand() * 0.26),
        s[1] + size * (0.16 + rand() * 0.22),
        rand,
        size * 0.12,
      ),
      2.6,
      0.5,
    );
  }
  draw(main, 8, 4.5);
}
function layer(w: number, h: number, dpr: number, draw: (pen: Pen) => void) {
  const k = document.createElement("canvas");
  k.width = Math.round(w * dpr);
  k.height = Math.round(h * dpr);
  const c = k.getContext("2d");
  if (!c) throw Error("Canvas unavailable");
  c.scale(dpr, dpr);
  draw(c);
  return k;
}

function landscape(c: Pen, p: Palette, stage: Stage, pw: number, warming: boolean) {
  const { width: w, height: h, ground: g, plot } = stage,
    small = w < 700;
  c.fillStyle = p.bg;
  c.fillRect(0, 0, w, h);
  const rand = rnd(91);
  c.fillStyle = p.line;
  for (let i = 0; i < w * 0.14 * (1 - pw); i++) {
    c.globalAlpha = 0.25 + rand() * 0.6;
    const r = 0.5 + rand() * 0.9;
    c.beginPath();
    c.arc(rand() * w, rand() * g * 0.72, r, 0, TAU);
    c.fill();
  }
  if (pw < 0.75) {
    const { x, y, r } = moonPosition(stage);
    if (r > 0) moon(c, p, x, y, r, Math.min(1, 1.5 - pw * 1.6));
  }
  const n = Math.round((small ? 3 : 4) + pw * (small ? 4 : 8));
  const cr = rnd(1207);
  for (let i = 0; i < n; i++) {
    const cw = (small ? 190 : 330) * (0.8 + cr() * 0.9) * (0.75 + pw * 0.45);
    const x = w * (((i * 0.381 + 0.09 + cr() * 0.08) % 1.08) - 0.02),
      y = g * (0.03 + (i % 3) * 0.085 + cr() * 0.05) + (1 - pw) * 18;
    cloud(c, p, x, y, cw, 300 + i * 41, 0.42 + pw * 0.5);
  }
  // far rain curtains
  c.strokeStyle = p.rain;
  for (let i = 0; i < w * 0.75 * pw; i++) {
    const x = rand() * w,
      y = g * (0.26 + rand() * 0.2),
      l = g * (0.16 + rand() * 0.34);
    c.globalAlpha = 0.07 + rand() * 0.16;
    c.lineWidth = 0.8;
    seg(c, x, y, x - l * 0.3, y + l);
  }
  hills(c, p, w, g, 7, g * (small ? 0.2 : 0.27));
  turf(c, p, w, g, h, 33);
  grass(c, p, w, g, 51, small ? 22 : 34, 3.4);
  c.globalAlpha = 1;

  grass(c, p, w, g + 6, 87, small ? 20 : 30, small ? 7 : 6);
  const s = small ? 0.5 : Math.min(1, Math.max(0.6, g / 640));
  for (const [x, dir] of [
    [-14, 1],
    [w + 14, -1],
  ])
    for (let i = 0; i < 5; i++)
      leafAt(c, p, x, g + 16 + i * 5, dir, (150 - i * 18) * s, dir * (-1.05 + i * 0.33));
  c.globalAlpha = 1;

  if (!plot.h) return;
  const { x: pad, y: top, h: height } = plot,
    mid = top + height / 2,
    end = pad + plot.w,
    lock = pad + 0.75 * plot.w;
  c.globalAlpha = 0.82;
  c.fillStyle = p.bg;
  c.fillRect(pad, top, end - pad, height);
  c.globalAlpha = 1;
  c.strokeStyle = p.line;
  c.lineWidth = 0.7;
  c.globalAlpha = 0.16;
  for (let s = 5; s < 120; s += 5) {
    const x = pad + (s / 120) * (end - pad);
    seg(c, x, top, x, top + height);
  }
  if (!warming) {
    c.save();
    c.beginPath();
    c.rect(lock, top, end - lock, height);
    c.clip();
    c.globalAlpha = 0.3;
    for (let x = lock - height; x < end; x += 8) seg(c, x, top + height, x + height, top);
    c.restore();
  }
  c.globalAlpha = 0.9;
  c.lineWidth = 1;
  for (const y of [top, top + height]) {
    seg(c, pad, y, end, y);
    for (let s = 0; s <= 120; s++) {
      const x = pad + (s / 120) * (end - pad),
        l = s % 15 ? (s % 5 ? 3 : 5) : 9;
      c.globalAlpha = s % 15 ? 0.45 : 0.95;
      seg(c, x, y, x, y + (y === top ? l : -l));
    }
    c.globalAlpha = 0.9;
  }
  if (!warming) {
    c.globalAlpha = 0.8;
    c.setLineDash([4, 5]);
    seg(c, lock, top, lock, top + height);
    c.setLineDash([]);
  }
  c.globalAlpha = 0.28;
  seg(c, pad, mid, end, mid);
}
// Keep each drop's speed and trajectory, but batch strokes of similar
// weight and brightness. Only the positions change on a new sample.
function rainField(w: number, g: number) {
  type Drop = { index: number; x: number; y: number; length: number; speed: number };
  const groups = Array.from({ length: 12 }, (): Drop[] => []);
  const random = rnd(548);
  const count = (w * g) / 2600;
  const span = w + 200;
  for (let index = 0; index < Math.round(count); index++) {
    const z = 0.5 + random() * 0.9;
    const length = (16 + random() * 34) * z;
    const y = random() * (g + length);
    const x = random() * span;
    const weight = Math.floor((z - 0.5) / 0.3);
    const brightness = Math.floor(random() * 4);
    groups[weight * 4 + brightness].push({ index, x, y, length, speed: 0.5 + z * 0.75 });
  }
  return (c: Pen, p: Palette, strength: number, time: number) => {
    if (strength <= 0.15) return;
    const visible = Math.round(count * strength);
    c.strokeStyle = p.rain;
    c.lineCap = "round";
    for (const [i, drops] of groups.entries()) {
      if (!drops.length || drops[0].index >= visible) continue;
      const z = 0.65 + Math.floor(i / 4) * 0.3;
      c.globalAlpha = (0.2 + ((i % 4) + 0.5) * 0.105) * (0.55 + z * 0.4);
      c.lineWidth = 0.7 + z * 0.7;
      c.beginPath();
      for (const drop of drops) {
        if (drop.index >= visible) break;
        const distance = time * drop.speed;
        const y = ((drop.y + distance) % (g + drop.length)) - drop.length;
        const x = ((((drop.x - distance * 0.3) % span) + span) % span) - 30;
        c.moveTo(x, y);
        c.lineTo(x - drop.length * 0.3, y + drop.length);
      }
      c.stroke();
    }
    c.globalAlpha = 1;
  };
}

// A repeated checkpoint can also be a real, flat second. Only cut out
// carried checkpoints when the coverage count accounts for every one.
export function priceGaps(m: MarketView) {
  const gaps: { start: number; end: number }[] = [];
  let missing = m.filled - m.coveredSeconds;
  if (missing > 0) {
    for (let i = 1; i < m.filled; i++) {
      const a = m.checkpoints[i - 1],
        b = m.checkpoints[i];
      if (a.price !== b.price || a.sumSq !== b.sumSq) continue;
      missing--;
      const last = gaps.at(-1);
      if (last?.end === i) last.end++;
      else gaps.push({ start: i, end: i + 1 });
    }
    if (missing !== 0) gaps.length = 0;
  }
  const elapsed = Math.min(120, Number(m.lastAt - m.openedAt));
  if (m.seasonId && elapsed > m.filled) gaps.push({ start: m.filled, end: elapsed });
  return gaps;
}

export function drawStrip(
  c: Pen,
  w: number,
  h: number,
  tape: Observation,
  reduced: boolean,
  p = NIGHT,
) {
  const { market: m, points } = tape;
  const result = m.results.find((r) => r.seasonId === m.seasonId);
  const x = (second: number) => (second * w) / 120;
  const y = (move: number) => h * 0.5 - h * 0.445 * deflection(move);
  const tip = points.at(-1);
  c.save();
  c.strokeStyle = p.trace;
  c.lineWidth = w < 700 ? 1.6 : 2.3;
  c.lineJoin = "round";
  c.beginPath();
  c.moveTo(m.seasonId === 0n && tip ? x(points[0].second) : 0, h * 0.5);
  const closing =
    result && !result.void ? points.findLast((point) => point.second < result.bell + 1) : undefined;
  for (const point of points) {
    c.lineTo(x(point.second), y(point.move));
    if (point === closing && result) c.lineTo(x(result.bell + 1), y(point.move));
  }
  c.stroke();
  for (const gap of priceGaps(m)) {
    const a = x(gap.start),
      b = x(gap.end);
    c.fillStyle = p.bg;
    c.fillRect(a, 1, b - a, h - 2);
    c.strokeStyle = p.line;
    c.lineWidth = 1;
    c.setLineDash([2, 7]);
    for (const f of [0.25, 0.5, 0.75]) seg(c, a, h * f, b, h * f);
    c.setLineDash([]);
  }
  const drawing = drawingSecond(m, reduced);
  c.fillStyle = p.petal2;
  c.strokeStyle = p.petal2;
  if (result && !result.void) {
    const bx = x(result.bell + 1);
    const by = y(closing?.move ?? 0);
    c.translate(bx, 0);
    c.beginPath();
    c.arc(0, by, 7, 0, TAU);
    c.fill();
    c.restore();
    return { x: bx, y: by };
  }
  if (drawing !== null) {
    const sx = x(drawing + 0.5);
    c.lineWidth = 2.5;
    if (!reduced) seg(c, sx, 0, sx, h);
    const label = reduced ? "90–119s" : `${drawing}s`;
    c.font = "600 12px Plex,monospace";
    c.textAlign = "center";
    const center = Math.min(w - 32, Math.max(w * 0.75 + 32, sx));
    c.fillStyle = p.bg;
    c.fillRect(center - 32, h * 0.72 - 12, 64, 22);
    c.fillStyle = p === PAPER ? "#a63217" : "#ff8b60";
    c.fillText(label, center, h * 0.72 + 4);
  } else if (tip) {
    const nx = x(tip.second),
      ny = y(tip.move);
    c.beginPath();
    c.arc(nx, ny, w < 700 ? 4 : 6, 0, TAU);
    c.fill();
    for (let i = 0; i < 20; i++) {
      const a = (i / 20) * TAU;
      c.globalAlpha = 0.8;
      c.lineWidth = 1;
      seg(
        c,
        nx + Math.cos(a) * 10,
        ny + Math.sin(a) * 10,
        nx + Math.cos(a) * (i % 2 ? 15 : 20),
        ny + Math.sin(a) * (i % 2 ? 15 : 20),
      );
    }
  }
  c.restore();
}

function engrave(
  p: Palette,
  w: number,
  h: number,
  seed: number,
  storm: boolean,
  blooms: number,
  pw: number,
) {
  const art: Engraving = { cuts: [], tips: [] };
  const gust = -0.1 - 0.17 * pw;
  if (!storm) {
    cactus(art, p, w * 0.5, h - 4, Math.min(w * 0.96, (h - 5) * 0.91), gust * 0.35, seed, blooms);
    return art;
  }
  const radius = flowerRadius(w, h, blooms);
  const stem = h - 1.17 * radius - 5;
  const center = w * 0.5 + Math.min(w * 0.12, -gust * stem * 0.5);
  for (let i = blooms - 1; i >= 0; i--) {
    const s = i % 2 ? -1 : 1,
      k = Math.ceil(i / 2);
    const length = stem * (1 - 0.17 * k);
    const base = center + s * k * radius * 0.34;
    const target = base + length * (gust * (0.55 + 0.12 * k) + s * k * 0.13);
    const lean = (Math.max(radius, Math.min(w - radius, target)) - base) / Math.max(1, length);
    poppy(
      art,
      i,
      p,
      base,
      h - 4,
      length,
      lean,
      0.62 + pw * 0.38,
      seed + i * 13,
      radius * (1 - 0.11 * k),
    );
  }
  return art;
}

function unfold(t: number, start = 0, end = 1) {
  return 1 - (1 - Math.min(1, Math.max(0, (t - start) / (end - start)))) ** 3;
}

// Pack the parts of just the changing specimen in one temporary sheet.
// Keep a transparent gutter between cuts for bilinear sampling.
function sheet(art: Engraving, width: number, height: number, dpr: number) {
  const maxWidth = Math.ceil(width * dpr) * 3;
  let left = 0,
    top = 0,
    bottom = 0;
  const tiles = art.cuts.map(({ index, kind, x, y, radius, draw }) => {
    const x0 = Math.max(0, Math.floor(x - radius));
    const y0 = kind === "stem" ? 0 : Math.max(0, Math.floor(y - radius));
    const w = Math.ceil((Math.min(width, x + radius) - x0) * dpr);
    const h = Math.ceil((Math.min(height, y + radius) - y0) * dpr);
    if (left + w > maxWidth) {
      left = 0;
      top = bottom;
    }
    const tile = { index, kind, x, y, draw, x0, y0, left, top, w, h };
    left += w + 2;
    bottom = Math.max(bottom, top + h + 2);
    return tile;
  });
  const image = layer(maxWidth, bottom, 1, (c) => {
    for (const tile of tiles) {
      c.save();
      c.beginPath();
      c.rect(tile.left, tile.top, tile.w, tile.h);
      c.clip();
      c.translate(tile.left, tile.top);
      c.scale(dpr, dpr);
      c.translate(-tile.x0, -tile.y0);
      tile.draw(c);
      c.restore();
    }
  });
  return (c: Pen, bed?: MovingBed) => {
    // When the bed widens for an extra stem, keep the old heads round.
    // Compensate for the bed transform and keep each stem attached.
    const opening = bed?.opening;
    const r = art.tips[0].r;
    const rx = bed?.radius ? (bed.radius * width) / bed.box.w : r;
    const ry = bed?.radius ? (bed.radius * height) / bed.box.h : r;
    const stem = height - 1.17 * r - 5;
    const stretch = bed?.radius ? (height - 1.17 * ry - 5) / stem : 1;
    const ground = height - 4;
    for (const { index, kind, x, y, x0, y0, left, top, w, h } of tiles) {
      const t = bed?.growth?.[index] ?? 1;
      if (t <= 0 || w <= 0 || h <= 0) continue;
      function stamp(sx: number, sy: number) {
        if (sx <= 0 || sy <= 0) return;
        c.drawImage(
          image,
          left,
          top,
          w,
          h,
          x + (x0 - x) * sx,
          ground + (y - ground) * stretch + (y0 - y) * sy,
          (w * sx) / dpr,
          (h * sy) / dpr,
        );
      }
      switch (kind) {
        case "stem": {
          const rise = unfold(t, 0, 0.46);
          stamp(Math.sqrt(rise), rise * stretch);
          break;
        }
        case "leaf": {
          const start = 0.28 + 0.2 * (1 - y / height);
          const size = unfold(t, start, start + 0.29);
          stamp((size * rx) / r, (size * ry) / r);
          break;
        }
        case "flower": {
          const size = unfold(t, 0.58);
          stamp((size * size * rx) / r, (size * ry) / r);
          if (opening && index === 0) {
            const spread = unfold(opening, 0.08) + 0.12 * Math.sin(Math.PI * opening);
            stamp((spread * spread * rx) / r, (spread * ry) / r);
          }
          break;
        }
        case "pad": {
          const size = opening && index > 0 ? t * (1 + 0.1 * Math.sin(Math.PI * opening)) : t;
          stamp(Math.sqrt(size), size);
          break;
        }
      }
    }
  };
}

function plantSprite(bed: MovingBed, p: Palette, dpr: number) {
  const { w, h } = bed.target ?? bed.box;
  const { plant, blooms } = bed;
  const art = engrave(p, w, h, plant.shape.seed, plant.side === "storm", blooms, 0.8);
  const parts = bed.growth && sheet(art, w, h, dpr);
  const image = layer(w, h, dpr, (pen) => {
    if (parts) parts(pen);
    else for (const cut of art.cuts) cut.draw(pen);
  });
  return { image, parts, tips: art.tips, w, h };
}

function loosePetal(p: Palette) {
  return layer(20, 32, 2, (c) => {
    const shape = new Path2D("M10 31 C5 24 -4 5 5 2 Q8 0 10 3 Q15 -1 18 5 Q20 13 10 31Z");
    c.fillStyle = p.petal2;
    c.fill(shape);
    c.strokeStyle = p.vein;
    c.lineWidth = 1.4;
    c.stroke(shape);
    c.clip(shape);
    for (let i = -4; i <= 4; i++) {
      c.strokeStyle = i % 3 ? p.petal : p.glint;
      c.beginPath();
      c.moveTo(10, 30);
      c.quadraticCurveTo(10 + i * 2.8, 14, 10 + i * 2, 4);
      c.stroke();
    }
  });
}

function scatter(
  c: Pen,
  stage: Stage,
  tips: Tip[],
  seed: number,
  petal: HTMLCanvasElement,
  progress: number,
) {
  const { ground, width, plot, avoid } = stage;
  const rand = rnd(seed);
  c.save();
  // Stay below the trace and above the labels. The HTML sits above this
  // canvas, but also leave the transparent parts of the readings clear.
  c.beginPath();
  const sky = plot.y + plot.h;
  c.rect(0, sky, width, ground - sky);
  for (const b of avoid) c.rect(b.x, b.y, b.w, b.h);
  c.clip("evenodd");
  for (let i = 0; i < 40; i++) {
    const tip = tips[i % tips.length];
    const delay = rand() * 0.29;
    const t = Math.min(1, (progress - delay) / (0.53 + rand() * 0.18));
    const phase = TAU * rand();
    const length = Math.min(26, Math.max(9, tip.r * 0.64)) * (0.65 + rand() * 0.55);
    const x0 = tip.x + Math.cos(phase) * tip.r * 0.65;
    const y0 = tip.y + Math.sin(phase) * tip.r * 0.57;
    const land = Math.max(
      10,
      Math.min(width - 10, x0 + (rand() - 0.81) * Math.min(460, width * 0.6)),
    );
    const lift = Math.min(90, (ground - y0) * 0.48) * (0.3 + rand());
    const floor = ground - length * (0.14 + 0.27 * rand());
    const spin = (rand() - 0.5) * 10;
    if (t <= 0) continue;
    const wave = Math.sin(Math.PI * t);
    const x = x0 + (land - x0) * t + wave * Math.sin(phase + 10 * t) * 24;
    const y = y0 + (floor - y0) * t ** 1.65 - wave * lift;
    const angle = Math.PI / 2 + 0.2 * Math.sin(phase) + (1 - t) * (spin + Math.sin(phase + 12 * t));
    const breadth = length * (0.24 + 0.38 * Math.abs(Math.cos(phase + 9 * t)));
    c.save();
    c.translate(x, y);
    c.rotate(angle);
    c.drawImage(petal, -breadth / 2, -length / 2, breadth, length);
    c.restore();
  }
  c.restore();
}

export interface Frame {
  stage: Stage;
  beds: MovingBed[];
  petals?: number;
  flowers?: number;
  tape?: Observation;
  flash: boolean;
  bolt: boolean;
  proof: boolean;
  reduced: boolean;
}

export function renderer(c: Pen) {
  let key = "";
  let background: HTMLCanvasElement;
  let shower: ReturnType<typeof rainField>;
  const sprites = new Map<string, ReturnType<typeof plantSprite>>();
  let petal: HTMLCanvasElement | undefined;
  let bloom: HTMLCanvasElement | undefined;
  let lightning: { key: string; image: HTMLCanvasElement } | undefined;
  return ({ stage, beds, tape, flash, bolt, proof, reduced, petals = 0, flowers = 0 }: Frame) => {
    const { width: w, height: h, ground: g, plot } = stage;
    if (!w || !h) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const p = proof || flash ? PAPER : NIGHT;
    const strength = proof ? 1 : tape ? stormStrength(plate(tape.market).ratio) : 0;
    const pw = Math.round(strength * 12) / 12;
    const warming = tape?.market.seasonId === 0n;
    const moon = pw < 0.75 ? moonPosition(stage) : undefined;
    const revision = [
      moon?.x,
      moon?.y,
      moon?.r,
      w,
      h,
      dpr,
      g,
      plot.x,
      plot.y,
      plot.w,
      plot.h,
      pw,
      p.bg,
      warming,
    ].join();
    if (key !== revision) {
      if (c.canvas.width !== Math.round(w * dpr) || c.canvas.height !== Math.round(h * dpr)) {
        c.canvas.width = Math.round(w * dpr);
        c.canvas.height = Math.round(h * dpr);
      }
      key = revision;
      background = layer(w, h, dpr, (pen) => landscape(pen, p, stage, pw, warming));
      shower = rainField(w, g);
    }
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.globalAlpha = 1;
    c.drawImage(background, 0, 0, w, h);
    if (proof) {
      const narrow = w < 850;
      const scale = Math.min(1, w / 1050);
      const base = narrow ? g - 185 : g - 360;
      for (const [x, side, blooms, seed, size] of [
        [0.66, false, 3, 9, 0.48],
        [0.8, true, 5, 77, 1],
        [0.93, false, 2, 5, 0.36],
      ] as const) {
        const height = (g - base) * size,
          width = height * (side ? 0.95 : 0.85);
        c.save();
        c.translate(w * (narrow ? (x - 0.56) * 2.12 : x) - width / 2, g - height);
        for (const cut of engrave(p, width, height, seed, side, blooms, pw).cuts) cut.draw(c);
        c.restore();
      }
      shower(c, p, 1, 1234);
      strike(
        c,
        p,
        w * (narrow ? 0.38 : 0.71),
        narrow ? base - 30 : -6,
        w * (narrow ? 0.54 : 0.8),
        g,
        4211,
        g * 0.9 * scale,
      );
      return;
    }
    if (!tape) return;

    const tick = Number(tape.market.meter.samples % 100000n);
    const used = new Set<string>();
    let scattering: { tips: Tip[]; seed: number } | undefined;
    for (const bed of beds) {
      const { plant, box, blooms, growth } = bed;
      const { x, y, w: width, h: height } = box;
      if (height < 10) continue;
      // Weather and small layout changes only move the cached artwork.
      const id = [plant.id, blooms, dpr, p.bg].join();
      used.add(id);
      let sprite = sprites.get(id);
      const target = bed.target ?? box;
      if (
        !sprite ||
        (growth && !sprite.parts) ||
        Math.abs(sprite.w - target.w) > target.w * 0.2 ||
        Math.abs(sprite.h - target.h) > target.h * 0.2
      ) {
        sprite = plantSprite(bed, p, dpr);
        sprites.set(id, sprite);
      }
      const sway = reduced ? 0 : strength * Math.sin(tick * 0.27 + plant.shape.seed) * 0.018;
      const shift = (0.8 - strength) * 0.08 + sway;
      const dx = height * shift * (plant.side === "storm" ? 1 : 0.25);
      // Anchor the roots and keep the sheared image inside its bed.
      const sx = (width - Math.abs(dx)) / sprite.w;
      const sy = height / sprite.h;
      const base = x + Math.max(0, dx);
      c.setTransform(dpr * sx, 0, (-dpr * dx) / sprite.h, dpr * sy, base * dpr, y * dpr);
      if (growth && sprite.parts) sprite.parts(c, bed);
      else {
        sprite.parts = undefined;
        c.drawImage(sprite.image, 0, 0, sprite.w, sprite.h);
      }
      if (!plant.own) continue;
      if (flowers && plant.side === "calm") {
        bloom ??= layer(40, 40, 2, (pen) => blossom(pen, p, 20, 20, 0, 1, rnd(21), 17));
        for (const [i, tip] of sprite.tips.entries()) {
          const size = unfold(flowers, i * 0.075, 0.6 + i * 0.075);
          const r = Math.max(5, tip.r) * size;
          c.drawImage(bloom, tip.x - r * size, tip.y - r, 2 * r * size, 2 * r);
        }
      }
      if (petals && plant.side === "storm") {
        scattering = {
          seed: plant.shape.seed,
          // A petal leaves the crown once. Sway on later ticks must not
          // drag fallen petals along the ground.
          tips: sprite.tips.map((tip) => ({
            x: x + (tip.x * width) / sprite.w,
            y: y + tip.y * sy,
            r: (tip.r * width) / sprite.w,
          })),
        };
      }
    }
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    for (const id of sprites.keys()) if (!used.has(id)) sprites.delete(id);
    if (scattering) {
      petal ??= loosePetal(p);
      scatter(c, stage, scattering.tips, scattering.seed, petal, petals);
    }
    // The ref can advance before the next layout. The trace and tip always
    // have the last word if a new tick lands in the empty sky.
    c.save();
    c.translate(plot.x, plot.y);
    const bell = drawStrip(c, plot.w, plot.h, tape, reduced, p);
    c.restore();
    shower(c, p, strength, reduced ? 1234 : tick * 100);
    if (bolt && bell && !reduced) {
      const x = plot.x + bell.x,
        y = plot.y + bell.y;
      const boltKey = [x, y, w, h, dpr, p.bg].join();
      if (lightning?.key !== boltKey) {
        lightning = {
          key: boltKey,
          image: layer(w, h, dpr, (pen) => strike(pen, p, x, y, w * 0.66, g + 2, 4211, g * 0.9)),
        };
      }
      c.drawImage(lightning.image, 0, 0, w, h);
      c.globalAlpha = 1;
      c.fillStyle = p.petal2;
      c.beginPath();
      c.arc(x, y, 7, 0, TAU);
      c.fill();
    } else lightning = undefined;
  };
}
