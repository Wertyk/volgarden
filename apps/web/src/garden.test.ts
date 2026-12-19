import { SHARE } from "@volgarden/domain";
import { expect, it } from "vitest";
import { fakeSession, sample } from "./fake";
import { type GardenView, gardenMotion, win } from "./garden";
import { layout } from "./geometry";
import { emptyPlayer, plants } from "./model";

function view(shares: number, options: Partial<GardenView> = {}): GardenView {
  const market = sample(500);
  const all = plants(
    market,
    [
      { ...emptyPlayer("visitor"), seasonId: 1n, storm: BigInt(shares) * SHARE },
      { ...emptyPlayer("bot"), seasonId: 1n, calm: 55n * SHARE },
    ],
    "visitor",
  );
  const { beds } = layout(all, 1440, 500, 140, []);
  return { season: 1n, all, beds, epoch: 1, ...options };
}

it("grows a five-flower bush from bare soil, gliding the other bed and its label together", () => {
  const motion = gardenMotion();
  const before = view(0);
  const after = view(700);
  motion.update(before, 0);
  motion.update(after, 100);
  expect(motion.frame(100).beds[1].growth).toEqual([0, 0, 0, 0, 0]);
  const [moved, bush] = motion.frame(300).beds;
  expect(moved.box.x).toBeLessThan(before.beds[0].box.x);
  expect(moved.box.x).toBeGreaterThan(after.beds[0].box.x);
  expect(moved.label.w).toBeLessThan(before.beds[0].label.w);
  expect(moved.label.w).toBeGreaterThan(after.beds[0].label.w);
  expect(bush.growth?.[0]).toBeGreaterThan(0);
  expect(motion.frame(500).beds[0].box).toEqual(after.beds[0].box);
  expect(motion.frame(999).active).toBe(true);
  expect(motion.frame(1000).active).toBe(false);
  expect(motion.frame(1000).beds[1].box).toEqual(after.beds[1].box);
});

it("adds to a living bush, keeps interrupted growth, and shrinks even the last sale", () => {
  const motion = gardenMotion();
  motion.update(view(100), 0);
  expect(motion.frame(0).active).toBe(false);
  motion.update(view(200), 100);
  expect(motion.frame(100).beds[1].growth).toEqual([1, 0]);
  const halfway = motion.frame(500).beds[1];
  motion.update(view(310), 500);
  expect(motion.frame(500).beds[1].growth).toEqual([...(halfway.growth ?? []), 0]);
  expect(motion.frame(500).beds[1].box).toEqual(halfway.box);
  motion.update(view(315), 1500);
  expect(motion.frame(1600).active).toBe(true);
  motion.update(view(100), 2500);
  expect(motion.frame(2700).beds[1].box.h).toBeGreaterThan(view(100).beds[1].box.h);
  expect(motion.frame(2900).active).toBe(false);
  motion.update(view(0), 3000);
  expect(motion.frame(3200).beds[1].box.h).toBeLessThan(view(100).beds[1].box.h);
  expect(motion.frame(3400).beds).toHaveLength(1);
});

it("grows other people's cacti pad by pad and ignores changes in price or visibility alone", () => {
  const motion = gardenMotion();
  motion.update(view(0, { all: [], beds: [] }), 0);
  motion.update(view(0), 100);
  const pads = motion.frame(390).beds[0].growth;
  expect(pads?.[0]).toBeGreaterThan(pads?.[1] ?? 0);
  expect(pads?.at(-1)).toBe(0);
  const price = view(0);
  price.beds[0].plant.value += SHARE;
  motion.update(price, 1100);
  expect(motion.frame(1100).active).toBe(false);
  motion.update(view(0, { beds: [] }), 1200);
  motion.update(view(0), 1300);
  expect(motion.frame(1300).active).toBe(false);
});

it("uses the first scan, reconnect, long gap, resize and tab return as baselines", () => {
  for (const [epoch, time, snap] of [
    [2, 100, false],
    [1, 3600, false],
    [1, 100, true],
  ] as const) {
    const motion = gardenMotion();
    motion.update(view(0), 0);
    motion.update(view(700, { epoch }), time, snap);
    expect(motion.frame(time).active).toBe(false);
    expect(motion.frame(time).beds).toEqual(view(700).beds);
    motion.update(view(710, { epoch }), time + 100);
    expect(motion.frame(time + 100).active).toBe(true);
  }
  const motion = gardenMotion();
  motion.update(view(0, { epoch: undefined }), 0);
  motion.update(view(150), 100);
  expect(motion.frame(100).active).toBe(false);
});

it("starts a confirmed opening trade before the first scan and never restarts it on that scan", () => {
  const motion = gardenMotion();
  motion.update(view(0, { season: 0n, epoch: undefined }), 0);
  const confirmed = {};
  motion.update(view(50, { epoch: undefined, confirmed }), 100);
  expect(motion.frame(100).beds[1].growth).toEqual([0]);
  motion.update(view(50, { confirmed }), 500);
  expect(motion.frame(500).active).toBe(true);
  expect(motion.frame(1000).active).toBe(false);
});

it("checks actual held sides and combined net proceeds at a non-void bell", async () => {
  const { market } = await fakeSession("result").feed.snapshot();
  const result = { ...market.results[0], stormPpm: 750000n };
  const player = {
    ...emptyPlayer("me"),
    seasonId: result.seasonId,
    storm: 4n * SHARE,
    invested: 3n * SHARE,
  };
  expect(win(result, player)).toBeUndefined();
  expect(win(result, { ...player, invested: 4n * SHARE })).toBeUndefined();
  expect(win(result, { ...player, proceeds: 1n })).toBe("storm");
  expect(win(result, { ...player, storm: 0n, proceeds: 4n * SHARE })).toBeUndefined();
  expect(win(result, { ...player, storm: 0n, calm: 13n * SHARE })).toBe("calm");
  expect(win(result, { ...player, calm: 4n })).toBe("both");
  expect(win(result, { ...player, seasonId: 0n, proceeds: SHARE })).toBeUndefined();
  expect(win({ ...result, void: true }, { ...player, proceeds: SHARE })).toBeUndefined();
  expect(win(result, undefined)).toBeUndefined();
  expect(win(undefined, player)).toBeUndefined();
});

it("finishes reduced or interrupted motion immediately and never repeats a win on later ticks", () => {
  for (const reduced of [true, false]) {
    const motion = gardenMotion();
    motion.update(view(0), 0);
    motion.update(view(90), 100, reduced);
    expect(motion.frame(100).active).toBe(!reduced);
    const settled = view(90, { win: "both" });
    motion.update(settled, 1500, reduced);
    expect(motion.frame(1500).petals).toBe(reduced ? 1 : 0);
    expect(motion.frame(1500).flowers).toBe(reduced ? 1 : 0);
    motion.update(settled, 2000, reduced);
    expect(motion.frame(3000).petals).toBe(reduced ? 1 : 0.5);
    expect(motion.frame(3000).flowers).toBe(1);
    motion.update(settled, 4500);
    expect(motion.frame(4500)).toMatchObject({ active: false, petals: 1, flowers: 1 });
    motion.update(view(90), 4510);
    motion.update(settled, 4520);
    expect(motion.frame(4520)).toMatchObject({ active: false, petals: 1, flowers: 1 });
    motion.update(view(90, { season: 2n }), 4600);
    expect(motion.frame(4600)).toMatchObject({ petals: 0, flowers: 0 });
  }
});

it("retargets a gliding neighbour without a jump or restarting its own growth", () => {
  const motion = gardenMotion();
  motion.update(view(0, { all: [], beds: [] }), 0);
  motion.update(view(0), 100);
  motion.update(view(700), 250);
  const mid = motion.frame(450).beds[0];
  motion.update(view(0), 450);
  expect(motion.frame(450).beds[0].box).toEqual(mid.box);
  expect(motion.frame(450).beds[0].label).toEqual(mid.label);
  expect(motion.frame(950).beds[0].box).toEqual(view(0).beds[0].box);
  expect(motion.frame(1000).active).toBe(false);
});

it("keeps the existing crown at its present radius when another bloom changes the spacing", () => {
  const motion = gardenMotion();
  const narrow = (shares: number) => {
    const next = view(shares);
    next.beds[1].box = { x: 10, y: 300, w: 100, h: 200 };
    return next;
  };
  motion.update(narrow(100), 0);
  motion.update(narrow(250), 100);
  expect(motion.frame(100).beds[1].radius).toBeCloseTo(100 / 2.85);
  const mid = motion.frame(500).beds[1].radius;
  expect(mid).toBeGreaterThan(100 / 3.5);
  expect(mid).toBeLessThan(100 / 2.85);
  motion.update(narrow(550), 500);
  expect(motion.frame(500).beds[1].radius).toBe(mid);
  expect(motion.frame(1399).beds[1].radius).toBeCloseTo(100 / 4.55);
});
