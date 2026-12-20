// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { SHARE } from "@volgarden/domain";
import { afterEach, expect, it, vi } from "vitest";
import { fakeSession, sample } from "./fake";
import { type Box, layout, moonPosition, ownerCard } from "./geometry";
import { useStrike } from "./instruments";
import { App } from "./main";
import { emptyPlayer, plants, sides } from "./model";
import { Scene } from "./scene";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
});
const overlaps = (a: Box, b: Box) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

for (const width of [360, 390, 768, 1440, 1920]) {
  it.each([1, 4, 8, 30])(`fits %i positions and labels at ${width}px`, (count) => {
    const market = sample(500);
    const all = plants(
      market,
      Array.from({ length: count }, (_, i) => ({
        ...emptyPlayer(String(i)),
        seasonId: 1n,
        [i % 2 ? "calm" : "storm"]: BigInt(i + 1) * 100n * SHARE,
      })),
      "0",
    );
    const ground = width < 700 ? 380 : 500;
    const live = { x: width / 2 - 20, y: 132, w: 40, h: 40 };
    const readings = [
      { x: 0, y: 180, w: width * 0.4, h: 94 },
      { x: width * 0.6, y: 180, w: width * 0.4, h: 94 },
    ];
    const card = { x: 0, y: 180, w: Math.min(width, 490), h: 146 };
    for (const avoid of [readings, [card]]) {
      const { beds, more } = layout(all, width, ground, 174, avoid, width / 2);
      expect(beds.length).toBe(Math.min(count, width < 700 ? 4 : 8));
      expect(more).toBe(count - beds.length);
      expect(beds.some((b) => b.plant.own)).toBe(true);
      expect(
        beds
          .filter((b) => !b.plant.own)
          .map((b) => b.plant.shares)
          .sort(),
      ).toEqual(
        all
          .slice(1)
          .sort((a, b) => Number(b.shares - a.shares))
          .slice(0, beds.length - 1)
          .map((p) => p.shares)
          .sort(),
      );
      for (const { box, label } of beds) {
        expect(box.h).toBeGreaterThan(0);
        expect(box.y + box.h).toBeLessThanOrEqual(ground);
        expect(box.y).toBeGreaterThanOrEqual(0);
        for (const rect of [box, label]) {
          expect(rect.x).toBeGreaterThanOrEqual(0);
          expect(rect.x + rect.w).toBeLessThanOrEqual(width);
          expect([...avoid, live].some((a) => overlaps(a, rect))).toBe(false);
        }
        expect(label.w).toBeGreaterThanOrEqual(44);
        expect(beds.filter((b) => overlaps(b.label, label))).toHaveLength(1);
        const height = ground + label.h;
        const { left, bottom, width: w, maxHeight } = ownerCard({ width, height, avoid }, box);
        const details = { x: left, y: height - bottom - maxHeight, w, h: maxHeight };
        expect(w).toBeLessThanOrEqual(340);
        expect(left).toBeGreaterThanOrEqual(0);
        expect(left + w).toBeLessThanOrEqual(width);
        expect(box.x + box.w / 2).toBeGreaterThanOrEqual(left);
        expect(box.x + box.w / 2).toBeLessThanOrEqual(left + w);
        expect(details.y).toBeGreaterThanOrEqual(0);
        expect(maxHeight).toBeGreaterThanOrEqual(94);
        expect(height - bottom).toBeLessThanOrEqual(box.y);
        expect(avoid.some((a) => overlaps(a, details))).toBe(false);
      }
    }
  });
}
it("keeps plant details opt-in and scoped to the current season", () => {
  const owner = "Dc7M11111111111111111111111111111111111112RJ";
  const garden = (seasonId: bigint, settled = false) => (
    <Scene
      mode={settled ? "result" : "trade"}
      m={{ ...sample(500), seasonId, phase: settled ? "idle" : "live" }}
      players={[{ ...emptyPlayer(owner), seasonId, storm: SHARE, calm: SHARE }]}
    />
  );
  const { rerender } = render(garden(1n));
  const calm = screen.getByRole("button", { name: /Calm/ });
  const storm = screen.getByRole("button", { name: /Storm/ });
  const details = () => screen.queryByRole("complementary");
  fireEvent.pointerEnter(calm, { pointerType: "mouse" });
  calm.focus();
  expect(details()).toBeNull();
  fireEvent.click(calm);
  expect(details()?.textContent).toContain("Dc7M…2RJ");
  expect(details()?.textContent).not.toContain(owner);
  expect(screen.getByRole("link", { name: /View owner/ }).getAttribute("href")).toContain(owner);
  fireEvent.click(screen.getByText("Dc7M…2RJ"));
  expect(calm.getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(calm);
  expect(details()).toBeNull();
  fireEvent.click(calm);
  fireEvent.click(storm);
  fireEvent.pointerEnter(calm, { pointerType: "mouse" });
  expect(details()?.textContent).toContain("Storm");
  expect(calm.getAttribute("aria-expanded")).toBe("false");
  fireEvent.keyDown(document, { key: "Escape" });
  expect(details()).toBeNull();
  fireEvent.click(storm);
  fireEvent.click(document.body);
  expect(details()).toBeNull();
  fireEvent.click(storm);
  rerender(garden(1n));
  expect(details()).toBeTruthy();
  rerender(garden(2n));
  expect(details()).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Storm/ }));
  expect(details()).toBeTruthy();
  rerender(garden(2n, true));
  expect(details()).toBeNull();
});

it.each([true, false])("witnesses one callback per season, reduced motion %s", async (reduced) => {
  const m = sample(1199);
  const result = (await fakeSession("result").feed.snapshot()).market;
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", () => ({ matches: reduced }));
  const witness = vi.fn();
  const view = renderHook((market) => useStrike(market, witness), { initialProps: result });
  expect(view.result.current).toBeNull();
  expect(witness).not.toHaveBeenCalled();
  view.rerender({ ...m, seasonId: 2n });
  const next = { ...result, seasonId: 2n, results: [{ ...result.results[0], seasonId: 2n }] };
  view.rerender(next);
  expect(view.result.current).toEqual(reduced ? null : { bell: 106, flash: true });
  act(() => vi.advanceTimersByTime(280));
  expect(view.result.current).toEqual(reduced ? null : { bell: 106, flash: false });
  act(() => vi.advanceTimersByTime(2720));
  expect(view.result.current).toBeNull();
  view.rerender({ ...m, seasonId: 2n });
  view.rerender(next);
  expect(view.result.current).toBeNull();
  expect(witness).toHaveBeenCalledExactlyOnceWith(2n);
});
it.each(["guide", "leaderboard", "cash"])("opens #%s and restores keyboard focus", async (id) => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  history.replaceState(null, "", `/?fake=live#${id}`);
  render(<App />);
  const dialog = screen.getByRole("dialog");
  expect(dialog.contains(document.activeElement)).toBe(true);
  expect(screen.getByRole("tab", { selected: true }).getAttribute("aria-controls")).toBe(id);
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(location.hash).toBe("");
  const opener = screen.getByRole("button", { name: "How it works" });
  opener.focus();
  fireEvent.click(opener);
  expect(dialog.contains(document.activeElement)).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Close menu" }));
  expect(document.activeElement).toBe(opener);
});
it("orders Calm before Storm on the page and in the keyboard sequence", async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  history.replaceState(null, "", "/?fake=live");
  render(<App />);
  await screen.findByText("Practice feed");
  fireEvent.click(screen.getByRole("button", { name: /^Play/ }));
  await screen.findByText("1,000.00 DEW");
  expect(sides).toEqual(["calm", "storm"]);
  expect(
    screen.getAllByRole("button", { name: /It will/ }).map((b) => [b.className, b.tabIndex]),
  ).toEqual([
    ["order calm", 0],
    ["order storm", 0],
  ]);
});
it("distinguishes a paused clock from a coverage gap and flat ticks", async () => {
  const { priceGaps } = await import("./drawing");
  const paused = (await fakeSession("paused").feed.snapshot()).market;
  const { plate } = await import("./model");
  expect(plate(paused).paused).toBe(true);
  const gap = (await fakeSession("void").feed.snapshot()).market;
  expect(priceGaps(gap)).toEqual([{ start: 34, end: 82 }]);
  expect(priceGaps({ ...gap, coveredSeconds: 120 })).toEqual([]);
});
it("keeps both small holdings ahead of the largest strangers", async () => {
  const session = fakeSession("crowd");
  const { market } = await session.feed.snapshot();
  const player = { ...emptyPlayer("mine"), calm: 1n, storm: 2n, seasonId: market.seasonId };
  const all = plants(market, [player, ...(await session.positions())], "mine");
  for (const width of [360, 1440]) {
    const { beds, more } = layout(all, width, 400, 170, []);
    expect(more).toBe(width === 360 ? 28 : 24);
    expect(beds.filter((b) => b.plant.own).map((b) => b.plant.side)).toEqual(["calm", "storm"]);
  }
});

it("does not animate a hidden settlement or forget a season on a short disconnect", async () => {
  const live = sample(1199);
  const settled = (await fakeSession("result").feed.snapshot()).market;
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  const witness = vi.fn();
  const view = renderHook((market?: typeof live) => useStrike(market, witness), {
    initialProps: live,
  });
  view.rerender(settled);
  expect(view.result.current).toBeNull();
  expect(witness).not.toHaveBeenCalled();
  hidden.mockReturnValue(false);
  view.rerender({ ...live, seasonId: 2n });
  view.rerender(undefined);
  view.rerender({ ...settled, seasonId: 2n, results: [{ ...settled.results[0], seasonId: 2n }] });
  expect(view.result.current).toEqual({ bell: 106, flash: true });
});

it("fills the welcome scene with up to four of the largest positions and no counter", async () => {
  const session = fakeSession("live");
  const { market } = await session.feed.snapshot();
  const all = plants(market, await session.positions());
  const welcome = { x: 48, y: 270, w: 570, h: 430 };
  const { beds, more } = layout(all, 1440, 741, 253, [welcome], 700, { first: true });
  expect(beds.map((b) => b.plant.shares / SHARE).sort((a, b) => Number(b - a))).toEqual([
    360n,
    283n,
    190n,
    91n,
  ]);
  expect(more).toBe(0);
  expect(beds.every(({ box }) => !overlaps(box, welcome))).toBe(true);
  expect(Math.max(...beds.map(({ box }) => box.h))).toBeGreaterThan(400);
});

it("reserves a whole line for long bot names and drops the smallest plants first", async () => {
  const session = fakeSession("live");
  const { market } = await session.feed.snapshot();
  const all = plants(market, await session.positions());
  const tag = () => "Meteorologist · bot";
  const { beds, more } = layout(all, 360, 370, 168, [], undefined, { tag });
  expect(beds).toHaveLength(2);
  expect(more).toBe(all.length - 2);
  expect(beds.every(({ label }) => label.w >= tag().length * 6.6 + 5.5)).toBe(true);
});

it("keeps the moon and its rays under the trace and between the readings", () => {
  for (const width of [360, 768, 1440]) {
    const plot = { x: 16, y: 90, w: width - 32, h: width < 900 ? 112 : 168 };
    const edge = width * 0.36;
    const left = { x: 0, y: 270, w: edge, h: 115 };
    const right = { ...left, x: width - edge };
    for (const avoid of [[left, right], [{ ...left, w: width * 0.52 }], [{ ...left, w: width }]]) {
      const { x, y, r } = moonPosition({ width, height: 544, ground: 500, plot, avoid });
      expect(r).toBeGreaterThan(0);
      expect(y - 2.5 * r).toBeGreaterThan(plot.y + plot.h);
      expect(y + 2.5 * r).toBeLessThan(500);
      expect(avoid.some((box) => overlaps(box, { x: x - r, y: y - r, w: 2 * r, h: 2 * r }))).toBe(
        false,
      );
    }
  }
});

it.each([true, false])(
  "FINAL-06 reconciles an empty account with the full payout (harvest %s)",
  async (harvest) => {
    const { market } = await fakeSession("result").feed.snapshot();
    const settled = { ...market, results: [{ ...market.results[0], stormPpm: 800000n }] };
    const open = {
      ...emptyPlayer("owner"),
      seasonId: 1n,
      storm: 441787148n,
      invested: 250n * SHARE,
      proceeds: 1000000n,
    };
    const view = (p: typeof open) => (
      <Scene m={settled} players={[p]} owner={open.owner} mode="result" celebrate />
    );
    const { rerender } = render(view(open));
    expect(screen.getByRole("button", { name: /you · Storm · 353.42/ })).toBeTruthy();
    rerender(
      view({ ...open, storm: 0n, proceeds: open.proceeds + (harvest ? 353429718n : 240099999n) }),
    );
    expect(!!screen.queryByRole("button", { name: /you · Storm/ })).toBe(harvest);
  },
);
