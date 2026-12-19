import { type MarketView, SEASON_SECONDS, TRADE_SECONDS } from "@volgarden/domain";
import { type Observation, type Plant, voidPending } from "./model";

type Pen = CanvasRenderingContext2D;
const ink = "#26291e",
  blue = "#224993",
  paper = "#faf5e5",
  red = "#b5351b",
  moss = "#425d30";
const tau = Math.PI * 2;
function random(seed: number) {
  let x = seed;
  return () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return x / 4294967296;
  };
}
function line(c: Pen, x: number, y: number, u: number, v: number) {
  c.beginPath();
  c.moveTo(x, y);
  c.lineTo(u, v);
  c.stroke();
}
function oval(c: Pen, x: number, y: number, rx: number, ry: number, fill: string) {
  c.beginPath();
  c.ellipse(x, y, rx, ry, 0, 0, tau);
  c.fillStyle = fill;
  c.fill();
  c.stroke();
}
function path(c: Pen, d: string, fill?: string) {
  const p = new Path2D(d);
  if (fill) {
    c.fillStyle = fill;
    c.fill(p);
  }
  c.stroke(p);
}
function hatch(c: Pen, w: number, h: number, step: number) {
  for (let i = -h; i < w; i += step) line(c, i, h, i + h, 0);
}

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
  const sweep = reduced ? 0 : Math.cos(tau * (Number(m.meter.samples % 24n) / 24));
  return Math.round((first + last - (last - first) * sweep) / 2);
}

export function drawStrip(
  c: Pen,
  w: number,
  h: number,
  tape: Observation | undefined,
  reduced: boolean,
  flash: number,
) {
  const middle = h * 0.53;
  const points = tape?.points ?? [];
  const tip = points.at(-1);
  const x = (second: number) => (second * w) / 120;
  const result = tape?.market.results.find((r) => r.seasonId === tape.market.seasonId);
  c.save();
  c.fillStyle = "#fffcf15e";
  c.fillRect(0, 0, w, h);
  c.lineWidth = 0.55;
  const warming = tape?.market.seasonId === 0n;
  const samples = warming ? tape.market.meter.samples : (tape?.market.seasonSamples ?? 0n);
  const scroll = reduced ? 0 : Number(samples % 100n) / 100;
  for (let i = 0; i < 130; i++) {
    c.strokeStyle = i % 10 ? "#59574132" : "#59574166";
    line(c, x(i - scroll * 10), 0, x(i - scroll * 10), h);
  }
  c.strokeStyle = "#5957413d";
  for (let i = -5; i < 6; i++) line(c, 0, middle + (i * h) / 9, w, middle + (i * h) / 9);
  if (!warming) {
    c.save();
    c.translate(w * 0.75, 0);
    c.beginPath();
    c.rect(0, 0, w / 4, h);
    c.clip();
    c.fillStyle = "#83765012";
    c.fillRect(0, 0, w / 4, h);
    c.strokeStyle = "#62583952";
    hatch(c, w / 4, h, 7);
    c.restore();
    c.strokeStyle = "#504c3c";
    c.setLineDash([4, 3]);
    line(c, w * 0.75, 0, w * 0.75, h);
    c.setLineDash([]);
  }
  line(c, 0, middle, w, middle);
  c.lineWidth = 1;
  for (let i = 0; i <= 120; i++) {
    const notch = i % 5 ? 3 : i % 15 ? 6 : 9;
    line(c, x(i), 0, x(i), notch);
    line(c, x(i), h, x(i), h - notch);
  }
  if (!tip) {
    c.restore();
    return;
  }
  const y = (r: number) => middle - h * 0.445 * deflection(r);
  c.strokeStyle = blue;
  c.lineWidth = w < 500 ? 1.35 : 1.75;
  c.lineJoin = "round";
  c.beginPath();
  c.moveTo(warming ? x(points[0].second) : 0, middle);
  for (const point of points) {
    c.lineTo(x(point.second), y(point.move));
  }
  c.stroke();
  if (!result) {
    const drawing = tape ? drawingSecond(tape.market, reduced) : null;
    const end = x(drawing ?? tip.second);
    const penY = drawing === null ? y(tip.move) : h * 0.42;
    if (drawing !== null) {
      c.save();
      c.strokeStyle = red;
      c.lineWidth = 1;
      c.setLineDash([2, 3]);
      line(c, end, penY + 4, end, h);
      const label = reduced ? "90–119s" : `${drawing}s`;
      c.font = "600 12px Plex, monospace";
      c.textAlign = "center";
      const half = c.measureText(label).width / 2 + 5;
      const center = Math.min(w - half, Math.max(x(90) + half, end));
      c.fillStyle = paper;
      c.fillRect(center - half, h * 0.72 - 10, half * 2, 20);
      c.fillStyle = red;
      c.fillText(label, center, h * 0.72 + 4);
      c.restore();
    }
    c.save();
    c.translate(end, penY);
    c.lineWidth = 1.5;
    c.strokeStyle = drawing === null ? blue : red;
    oval(c, 0, 0, 4, 4, paper);
    oval(c, 0, 0, 1.8, 1.8, drawing === null ? blue : red);
    c.rotate(drawing !== null ? -0.38 : end > w * 0.9 ? -0.66 : 0.66);
    c.strokeStyle = ink;
    path(c, "M0 -3 L-6 -19 L-4 -28 H4 L6 -19 Z", paper);
    line(c, 0, -3, 0, -18);
    oval(c, 0, -17, 1.4, 1.4, ink);
    path(c, "M-5 -27 H5 V-250 H-5 Z", ink);
    c.strokeStyle = paper;
    c.lineWidth = 1;
    line(c, -2.5, -35, -2.5, -250);
    for (let i = 29; i < 34; i += 2) line(c, -5, -i, 5, -i);
    c.restore();
  } else if (!result.void) {
    c.translate(x(result.bell + 1), 0);
    c.strokeStyle = red;
    c.lineWidth = 1.7;
    line(c, 0, 0, 0, h);
    c.scale(1 + flash, 1);
    path(
      c,
      `M0 0 L-14 ${h * 0.32} L-3 ${h * 0.31} L-10 ${h * 0.58} L13 ${h * 0.2} L2 ${h * 0.22} L11 0Z`,
      flash ? paper : red,
    );
  }
  c.restore();
}

// Hills, field boundaries, coppices and individual grass blades. Render once per resize.
export function landscape(c: Pen, w: number, h: number) {
  const rand = random(759);
  const ground = h - 24;
  c.save();
  c.strokeStyle = ink;
  c.lineWidth = 0.65;
  for (let j = 0; j < 3; j++) {
    c.globalAlpha = 0.37 + j * 0.08;
    const hill = (x: number) =>
      ground -
      h *
        (0.33 -
          j * 0.097 +
          0.07 * Math.cos(x / 73 + j * 2) +
          0.052 * Math.cos(x / 37 + j) +
          0.024 * Math.sin(x / 15 + 2 * j));
    c.beginPath();
    c.moveTo(-2, ground);
    for (let x = -2; x < w + 4; x += 2) c.lineTo(x, hill(x) + rand() * 1.7);
    c.lineTo(w + 2, ground);
    c.fillStyle = paper;
    c.fill();
    c.stroke();
    for (let x = 0; x < w; x += 1 + rand() * 2.5) {
      const y = hill(x);
      if (hill(x + 4) > y) line(c, x, y + 2, x - 6, y + 5 + rand() * 7);
      if (j === 1 && Math.cos(x / 52) > 0.12) {
        const size = 2 + rand() * 10;
        line(c, x, y, x, y - size);
        for (let l = 0; l < 4; l++)
          line(c, x - size * 0.19, y - l * size * 0.18, x + size * 0.12, y - l * size * 0.18 - 0.6);
      }
    }
  }
  c.globalAlpha = 0.62;
  for (let x = 0; x < w; x += rand() * 5 + 1) {
    const size = rand() ** 3 * 16 + 3;
    c.strokeStyle = moss;
    const u = x + rand() * 10 - 5;
    line(c, x, ground, u, ground - size);
    if (size > 13) {
      for (let j = 0; j < 5; j++)
        line(c, u + (j % 2 ? 2 : -2), ground - size + j * 1.6, u, ground - size + j * 1.6 + 2);
    }
    line(c, x, ground, x - 4, ground - rand() * 6);
  }
  c.strokeStyle = ink;
  c.globalAlpha = 1;
  line(c, 0, ground, w, ground);
  for (let x = 0; x < w; x += rand() * 3) {
    c.lineWidth = rand() * 0.65 + 0.2;
    line(c, x, ground, x - 5, ground + rand() * 5);
  }
  c.restore();
}
// Ease into rain as the realised sigma approaches the line.
export function stormStrength(ratio: number) {
  const t = Math.max(0, Math.min(1, (ratio - 0.53) / 0.76));
  return t * t * (3 - 2 * t);
}

function sun(c: Pen, x: number, y: number) {
  c.save();
  c.translate(x, y);
  c.strokeStyle = "#925520";
  c.lineWidth = 0.9;
  for (let i = 0; i < 48; i++) {
    c.rotate(tau / 48);
    line(c, 14, 0, i % 2 ? 19 : i % 4 ? 25 : 31, 0);
  }
  oval(c, 0, 0, 11, 11, "#f2cd84");
  c.clip();
  c.lineWidth = 0.65;
  for (let i = 0; i < 22; i += 2.8) line(c, -14, 17 - i, 14, 9 - i);
  c.restore();
}

export function weather(c: Pen, w: number, h: number, strength: number) {
  c.save();
  c.globalAlpha = (1 - strength) ** 2;
  sun(c, Math.max(66, w * 0.14), 33);
  // Cross-hatch the top of the cloud bank.
  const rand = random(619);
  for (let x = -24; x < w + 48; x += 2.7) {
    const depth = h * (0.25 + 0.08 * Math.cos(x / 54) + 0.04 * Math.sin(x / 19));
    const y = depth * (0.6 + 0.4 * strength) + rand() * 7;
    c.globalAlpha = 0.56 * strength;
    c.strokeStyle = blue;
    c.lineWidth = 0.85;
    line(c, x, 0, x - y * 0.65, y);
    c.globalAlpha = 0.46 * strength;
    c.strokeStyle = ink;
    line(c, x, 0, x + y * 0.28, y * 0.46);
  }
  c.restore();
}

// Draw a separate foreground pass so that rain also falls across the plants.
export function rain(c: Pen, w: number, h: number, strength: number, tick: number) {
  if (!strength) return;
  const rand = random(548);
  const ground = h - 24;
  c.save();
  c.beginPath();
  c.rect(0, 0, w, ground);
  c.clip();
  c.strokeStyle = blue;
  for (let i = 0; i < (w * ground) / 245; i++) {
    const length = 7 + rand() * 14;
    const slope = 0.48 + rand() * 0.24;
    const travel = tick * (5 + length * 0.26);
    const y = ((rand() * (ground + length) + travel) % (ground + length)) - length;
    const x = (rand() * (w + 20) - ((travel * slope) % (w + 20)) + w + 20) % (w + 20);
    c.globalAlpha = strength * (0.32 + rand() * 0.47);
    c.lineWidth = i % 4 ? 0.9 : 1.25;
    line(c, x, y, x - length * slope, y + length);
  }
  c.restore();
}

function leaf(c: Pen, x: number, y: number, direction: number, size: number) {
  c.save();
  c.translate(x, y);
  c.scale(direction * size, size);
  c.lineWidth = 0.85;
  path(c, "M0 0 Q7 -19 29 -15 Q19 2 0 0Z", "#839061");
  path(c, "M0 0 Q12 -10 28 -15");
  c.lineWidth = 0.58;
  for (let i = 4; i < 23; i += 2.7) {
    const a = 4 * Math.sin((i / 26) * Math.PI);
    line(c, i, -i * 0.58 - 1, i + 1, -i * 0.58 - a - 2);
    line(c, i, -i * 0.58 - 1, i + a, -i * 0.58 + 0.4);
  }
  c.restore();
}

function flower(c: Pen, plant: Plant, height: number, bend: number, open: number) {
  const { seed, petals } = plant.shape;
  const rand = random(seed);
  const head = bend * height;
  const rise = height * (1 - 0.6 * bend * bend);
  const stem = `M0 0 Q0 ${-height * 0.55} ${head} ${-rise}`;
  c.lineWidth = 3.4;
  path(c, stem);
  c.strokeStyle = "#98a075";
  c.lineWidth = 1.2;
  path(c, stem);
  c.strokeStyle = ink;
  for (let j = 0; j < 4; j++) {
    const t = 0.14 + j * 0.16;
    leaf(
      c,
      head * t * t,
      -height * 1.1 * t * (1 - t) - rise * t * t,
      j % 2 ? 1 : -1,
      0.68 + rand() * 0.42 - j * 0.045,
    );
  }
  c.save();
  c.translate(head, -rise);
  c.rotate(bend * 1.6 + 0.04);
  c.scale(0.39 + 0.78 * open, 0.62 + 0.46 * open);
  c.lineWidth = 0.9;
  for (let j = 0; j < petals; j++) {
    c.rotate(tau / petals);
    c.save();
    c.scale(0.78 + rand() * 0.42, 0.88 + rand() * 0.23);
    path(
      c,
      "M0 0 C-5 -4 -12 -18 -6 -22 Q-4 -25 -1 -23 Q2 -26 5 -23 C12 -19 5 -4 0 0Z",
      j % 3 ? "#d9502c" : "#ee7043",
    );
    c.lineWidth = 0.48;
    for (let i = -2; i <= 2; i++) {
      c.strokeStyle = i % 2 ? "#7a2816" : "#ffe3af";
      path(c, `M0 -4 Q${i * 2.7} -13 ${i * 2.2} ${-16 - rand() * 6}`);
    }
    c.restore();
  }
  oval(c, 0, 0, 7, 6, "#eeb454");
  c.lineWidth = 0.8;
  for (let i = 0; i < 37; i++) {
    const angle = i * 2.4,
      r = Math.sqrt(i);
    oval(c, Math.cos(angle) * r, Math.sin(angle) * r * 0.8, 0.58, 0.55, ink);
  }
  c.restore();
}
function cactus(c: Pen, plant: Plant, height: number, bend: number) {
  const rand = random(plant.shape.seed);
  c.save();
  c.rotate(bend * 0.45);
  function pad(x: number, y: number, len: number, angle: number, width: number) {
    c.save();
    c.translate(x, y);
    c.rotate(angle);
    c.lineWidth = 1.1;
    oval(c, 0, -len / 2, width, len / 2, "#86935a");
    c.save();
    c.clip();
    for (let i = -width; i <= width; i += 2) {
      c.strokeStyle = i > 0 ? "#364925" : "#d6d39b";
      c.lineWidth = i > 0 ? 0.85 : 0.7;
      path(c, `M0 0 Q${i * 1.9} ${-len * 0.4} 0 ${-len}`);
    }
    c.restore();
    for (let j = 0; j < 14; j++) {
      const t = (j + 0.5) / 14;
      const dx = ((j % 3) - 1) * width * Math.sin(t * Math.PI) * 0.9;
      c.lineWidth = 0.9;
      oval(c, dx, -len * t, 1, 1, "#e6d197");
      line(c, dx, -len * t, dx + (dx >= 0 ? 2 : -2), -len * t - 3);
    }
    c.restore();
  }
  const half = height * 0.56;
  pad(0, 1, half, 0, 14);
  for (let i = 0; i < plant.shape.branches - 1; i++) {
    const dir = i % 2 ? -1 : 1;
    pad(
      dir * 7,
      -half * (0.42 + 0.13 * i),
      height * (0.35 + rand() * 0.16),
      dir * (0.53 + rand() * 0.35),
      10,
    );
  }
  const tilt = rand() * 0.44 - 0.22;
  pad(0, -half * 0.86, height * 0.54, tilt, 13);
  c.translate(Math.sin(tilt) * height * 0.54, -height);
  for (let i = -1; i <= 1; i++) oval(c, 3 * i, -1 + Math.abs(i) * 2, 2.4, 4, "#d6522f");
  c.restore();
}

function shadow(c: Pen, length: number, strength: number) {
  c.save();
  c.globalAlpha = 0.84 * (1 - strength) ** 2;
  c.strokeStyle = ink;
  c.lineWidth = 0.95;
  for (let i = 0; i < 6; i++) line(c, 0, 0, length, -9 - i * 0.85);
  for (let i = -11; i <= 11; i += 1.3) {
    const depth = Math.sqrt(121 - i * i) * 0.44;
    const y = -11 - i * 0.23;
    line(c, length + i, y + depth, length + i + depth, y - depth);
  }
  c.restore();
}

export function drawPlant(
  c: Pen,
  w: number,
  h: number,
  plant: Plant,
  strength: number,
  tick: number,
) {
  c.save();
  c.translate(w / 2, h - 23);
  const fit = Math.min((h - 23) / 145, w / 104, 1.4);
  c.scale(fit, fit);
  c.strokeStyle = ink;
  const height = plant.height * 113;
  shadow(c, Math.min(w / (2 * fit) - 14, height * 0.73), strength);
  const phase = tick * 0.21 + (plant.shape.seed % 13) * 0.075;
  const gust = 0.27 + 0.12 * Math.sin(phase) + 0.07 * Math.sin(phase * 0.47);
  const bend = plant.shape.lean * (1 - strength) - strength * gust;
  if (plant.side === "storm") {
    const limit = (w / (2 * fit) - 32) / height;
    flower(c, plant, height * (0.73 + strength * 0.27), Math.max(-limit, bend), strength);
  } else {
    const scale = 1 - strength * 0.46;
    c.scale(scale, scale);
    cactus(c, plant, height * 1.08, bend);
  }
  c.restore();
}
