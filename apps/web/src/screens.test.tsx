// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { GameError } from "@volgarden/application";
import { SHARE } from "@volgarden/domain";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Payout, Scale } from "./instruments";
import { App } from "./main";
import { emptyPlayer } from "./model";

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function show(mode: string) {
  history.replaceState(null, "", `/?fake=${mode}`);
  render(<App />);
}
it.each([
  ["connecting", /Connecting…/],
  ["live", /Practice feed/],
  ["lost", /Frozen/],
  ["warm", /Warming up/],
  ["locked", /Trading closed/],
  ["idle", /Between seasons/],
  ["drawing", /Drawing the bell/],
  ["void", /Too many prices went missing/],
  ["result", /Storm pays/],
  ["unavailable", /Devnet unavailable/],
  ["recorded", /Recorded season, not live/],
] as const)("renders %s with no unauthorised trading", async (mode, copy) => {
  show(mode);
  expect((await screen.findAllByText(copy)).length).toBeGreaterThan(0);
  expect(
    (screen.getByRole("button", { name: /It will shake/ }) as HTMLButtonElement).disabled,
  ).toBe(true);
});

async function play(mode: string) {
  show(mode);
  await screen.findByText(/Practice feed/);
  fireEvent.click(screen.getByRole("button", { name: /^Play\s*\+/ }));
}
it.each([
  ["limit", /Join limit/],
  ["sponsor", /sponsor is out/],
  ["refused", /The price moved\. Check the new price\./],
] as const)("explains %s", async (mode, message) => {
  await play(mode);
  if (mode === "refused") {
    await screen.findByText("1,000.00 DEW");
    fireEvent.click(screen.getByRole("button", { name: /It will shake/ }));
  }
  expect((await screen.findByRole("alert")).textContent).toMatch(message);
});
it("joins, dismisses hints, buys and sells from controls, sends DEW and returns", async () => {
  await play("live");
  await screen.findByText("1,000.00 DEW");
  fireEvent.click(screen.getByText(/Tall spikes/));
  fireEvent.click(screen.getByText(/Trade the gap/));
  fireEvent.click(screen.getByText("50"));
  expect(screen.queryAllByText(/×/, { selector: ".hint" })).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: /It will shake/ }));
  fireEvent.click(await screen.findByRole("button", { name: /you · Storm/ }));
  expect(screen.getByText(/View owner/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /Sell/ }));
  await screen.findByText(/Sold for/);
  fireEvent.click(screen.getByRole("button", { name: "Take your DEW home" }));
  fireEvent.change(screen.getByLabelText("Solana address"), {
    target: { value: "11111111111111111111111111111111" },
  });
  fireEvent.change(screen.getByLabelText("DEW amount"), { target: { value: "20" } });
  fireEvent.click(screen.getByRole("button", { name: /Send DEW/ }));
  await waitFor(() => expect(document.body.textContent).toContain("20.00\u00a0DEW sent"));
  expect(
    (screen.getByRole("button", { name: /It will settle/ }) as HTMLButtonElement).disabled,
  ).toBe(false);
});

it("retries configuration before falling back to the read-only captured stream", async () => {
  const { capture, encode } = await import("./recording");
  const { fakeSession } = await import("./fake");
  const session = fakeSession("live");
  const log = capture(session);
  log.append(await session.feed.snapshot(), 0, await session.positions());
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValueOnce(Error("offline"))
    .mockRejectedValueOnce(Error("offline"))
    .mockRejectedValueOnce(Error("offline"))
    .mockRejectedValueOnce(Error("recording interrupted"))
    .mockResolvedValueOnce(new Response(encode(log.data)));
  show("");
  await screen.findByText(/Recorded season, not live/, {}, { timeout: 2500 });
  expect(fetch.mock.calls.map((args) => args[0])).toEqual([
    "/api/config",
    "/api/config",
    "/api/config",
    "/season.json",
    "/season.json",
  ]);
  expect(screen.queryByText("Live")).toBeNull();
  expect(screen.queryByRole("button", { name: /^Play/ })).toBeNull();
  expect(await screen.findAllByText(/ · bot$/, { selector: ".plant b" })).toHaveLength(8);
});

it("reopens all five saved stages and keeps the receipt until a new withdrawal starts", async () => {
  const composition = await import("./composition");
  const { fakeSession } = await import("./fake");
  vi.spyOn(composition, "compose").mockImplementation(async () => fakeSession("cash"));
  vi.useFakeTimers();
  const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const reload = async () => {
    cleanup();
    vi.clearAllTimers();
    show("cash");
    await advance(300);
    await advance(0);
  };
  const send = async (amount: string) => {
    fireEvent.click(screen.getByRole("button", { name: "Take your DEW home" }));
    fireEvent.change(screen.getByLabelText("Solana address"), {
      target: { value: "11111111111111111111111111111111" },
    });
    fireEvent.change(screen.getByLabelText("DEW amount"), { target: { value: amount } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Send DEW" })));
  };
  try {
    await reload();
    fireEvent.click(screen.getByRole("button", { name: /^Play\s*\+/ }));
    await advance(200);
    await send("123.45");
    for (let step = 1; step <= 5; step++) {
      expect(screen.getByText(new RegExp(`Step ${step} of 5`))).toBeTruthy();
      expect(screen.queryByText(/Resume|Retry/)).toBeNull();
      expect(!!screen.queryByText(/123.45 DEW sent/)).toBe(step === 5);
      await reload();
      if (step % 2) await advance(1600);
    }
    expect(screen.getByText("876.55 DEW")).toBeTruthy();
    await reload();
    expect(screen.getByText("876.55 DEW")).toBeTruthy();
    expect(screen.getByText(/123.45 DEW sent/)).toBeTruthy();
    expect(screen.getByRole("link", { name: /Transaction/ }).getAttribute("href")).toContain(
      "/tx/practicePayment?",
    );
    await send("1");
    expect(screen.queryByText(/123.45 DEW sent/)).toBeNull();
    expect(screen.getByText(/Step 1 of 5/)).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it("checks an interrupted payment, shows its receipt through a failed rejoin and retries only on request", async () => {
  const composition = await import("./composition");
  const { fakeSession } = await import("./fake");
  const session = fakeSession("live");
  const account = await session.device(true);
  if (!account) throw Error();
  const { owner, game, journal } = account;
  const { actions } = game;
  await actions.join(owner);
  await actions.exit(owner, async () => {});
  const destination = "Dc7M11111111111111111111111111111111111112RJ";
  const request = { id: "saved", owner, destination, amount: 123450000n, rejoin: true };
  await actions.withdraw(owner, destination, request.amount, async (pending) => {
    await journal.save({ ...request, stage: "withdraw", pending, balanceBeforeSend: 1000000000n });
  });
  const withdraw = vi.spyOn(actions, "withdraw");
  const status = vi.spyOn(actions, "status");
  const rejoin = vi.spyOn(actions, "rejoin").mockRejectedValueOnce(Error("offline"));
  vi.spyOn(composition, "compose").mockResolvedValue(session);
  show("live");
  const link = await screen.findByRole("link", { name: /transaction/i });
  expect(link.getAttribute("href")).toBe(
    "https://explorer.solana.com/tx/practicePayment?cluster=devnet",
  );
  expect(screen.getByTitle(destination).textContent).toBe("Dc7M…2RJ");
  expect(screen.getByTitle(destination).getAttribute("aria-label")).toBe(destination);
  expect(screen.getByText(/123.45 DEW sent/)).toBeTruthy();
  expect(screen.getByText(/Step 5 of 5/)).toBeTruthy();
  expect(screen.queryByText(/Resume/)).toBeNull();
  expect(screen.getByRole("alert").textContent).toMatch(/return to the garden/i);
  expect(status).toHaveBeenCalledWith(
    "base",
    expect.objectContaining({ signature: "practicePayment" }),
    expect.any(Number),
  );
  expect(rejoin).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: /Retry/ }));
  await screen.findByText("876.55 DEW");
  expect(rejoin).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByText(/Step 5/)).toBeNull();
  cleanup();
  show("live");
  await screen.findByText("876.55 DEW");
  expect(screen.getByText(/123.45 DEW sent/)).toBeTruthy();
  expect(screen.getByRole("link", { name: /transaction/i }).getAttribute("href")).toBe(
    link.getAttribute("href"),
  );
  expect(withdraw).not.toHaveBeenCalled();
  expect(rejoin).toHaveBeenCalledTimes(2);
});

it("finishes an older saved return without asking to send again", async () => {
  const composition = await import("./composition");
  const { fakeSession } = await import("./fake");
  const session = fakeSession("live");
  const account = await session.device(true);
  if (!account) throw Error();
  await account.game.actions.join(account.owner);
  await account.game.actions.exit(account.owner, async () => {});
  const rejoin = vi.spyOn(account.game.actions, "rejoin");
  const withdraw = vi.spyOn(account.game.actions, "withdraw");
  await account.journal.save({
    stage: "rejoin",
    id: "legacy",
    owner: account.owner,
    destination: "11111111111111111111111111111111",
    amount: 20000001n,
    rejoin: true,
  });
  vi.spyOn(composition, "compose").mockResolvedValueOnce(session);
  show("live");
  await screen.findByText(/20.000001 DEW sent/);
  await screen.findByText("1,000.00 DEW");
  expect(rejoin).toHaveBeenCalledTimes(1);
  expect(withdraw).not.toHaveBeenCalled();
});

it("offers an address correction for a refused destination and never reports a cancelled transfer as paid", async () => {
  const composition = await import("./composition");
  const { fakeSession } = await import("./fake");
  const session = fakeSession("live");
  const account = await session.device(true);
  if (!account) throw Error();
  const { game, owner, journal } = account;
  await game.actions.join(owner);
  const exit = vi.spyOn(game.actions, "exit");
  const withdraw = vi.spyOn(game.actions, "withdraw");
  game.actions.validateDestination = async () => {
    throw new GameError("destination", "Enter a wallet address or an active DEW token account.");
  };
  await journal.save({
    id: "invalid",
    stage: "harvest",
    owner,
    destination: "11111111111111111111111111111111",
    amount: 20000000n,
    rejoin: true,
  });
  vi.spyOn(composition, "compose").mockResolvedValue(session);
  show("live");
  expect((await screen.findByRole("alert")).textContent).toContain("Enter a wallet address");
  fireEvent.click(screen.getByRole("button", { name: "Change address" }));
  await screen.findByLabelText("Solana address");
  expect((await journal.load())?.cancelled).toBe(true);
  cleanup();
  show("live");
  await screen.findByText("1,000.00 DEW");
  expect(screen.queryByText(/DEW sent/)).toBeNull();
  expect(exit).not.toHaveBeenCalled();
  expect(withdraw).not.toHaveBeenCalled();
});

it("shows season and all-time ranks and remembers mute", async () => {
  show("live");
  await screen.findByText("Practice feed");
  fireEvent.click(screen.getByRole("button", { name: "Mute" }));
  expect(localStorage.getItem("vg:mute")).toBe("yes");
  fireEvent.click(screen.getByRole("button", { name: "Leaderboard" }));
  await screen.findByText("Aster · bot", { selector: "td" });
  fireEvent.click(screen.getByRole("button", { name: "All-time" }));
  expect(screen.getByRole("button", { name: "All-time" }).getAttribute("aria-pressed")).toBe(
    "true",
  );
});

it("keeps the marks inside the ruler from zero through extreme readings", async () => {
  const { sample } = await import("./fake");
  const m = sample(500);
  const { container, rerender } = render(<Scale m={m} />);
  for (const [multiple, percent] of [
    [0, 5],
    [0.5, 17],
    [1, 50],
    [2, 83],
    [16, 95],
  ]) {
    const sumSq = BigInt(multiple ** 2 * Number(m.strike)) * 51n;
    rerender(<Scale m={{ ...m, sumSq, calmReserve: multiple ? 999999n : 0n, stormReserve: 1n }} />);
    expect(container.querySelector(".strikeLine")?.getAttribute("x1")).toBe("50%");
    expect(container.querySelector("circle")?.getAttribute("cx")).toBe(`${percent}%`);
    expect(container.querySelector("g.expected svg")?.getAttribute("x")).toBe(
      multiple ? "95%" : "5%",
    );
  }
});

it("compares the final reading with the settled line and leaves an empty idle scale alone", async () => {
  const { fakeSession } = await import("./fake");
  const { market } = await fakeSession("result").feed.snapshot();
  const result = { ...market.results[0], rate: 8_000_000_000n, strike: 2_250_000_000n };
  const settled = { ...market, results: [result] };
  const { container, rerender } = render(<Scale m={settled} />);
  expect(screen.queryByText("The line")).toBeNull();
  expect(container.querySelector(".now")?.textContent).toMatch(/^it shook 9\.8\sbp$/);
  expect(container.querySelector(".expected")).toBeNull();
  expect(container.querySelector(".strikeLine")?.getAttribute("x1")).toBe("50%");
  expect(parseFloat(container.querySelector("circle")?.getAttribute("cx") ?? "")).toBeCloseTo(
    50 + 33 * Math.log2(Math.sqrt(8 / 2.25)),
  );

  rerender(<Scale m={(await fakeSession("idle").feed.snapshot()).market} />);
  expect(screen.getByText("Market expects")).toBeTruthy();
  expect(container.querySelector(".expected strong")?.textContent).toMatch(/^—\sbp$/);
  expect(container.querySelector("g.expected")).toBeNull();
});

it.each([
  [0n, "−43.26"],
  [46n, "+2.74"],
] as const)("shows signed season P&L next to the payout with %s DEW sold", async (sold, pnl) => {
  const { fakeSession } = await import("./fake");
  const { market } = await fakeSession("result").feed.snapshot();
  const m = { ...market, results: [{ ...market.results[0], stormPpm: 67_400n }] };
  const player = {
    ...emptyPlayer("you"),
    seasonId: m.seasonId,
    storm: 100n * SHARE,
    invested: 50n * SHARE,
    proceeds: sold * SHARE,
  };
  render(<Payout m={m} players={[player]} owner="you" />);
  expect(screen.getByText(`Your payout · 6.74 DEW (${pnl})`)).toBeTruthy();
});

it.each([false, true])(
  "draws, strikes and offers only the settled win (reduced motion %s)",
  async (reduced) => {
    const composition = await import("./composition");
    const { fakeSession } = await import("./fake");
    vi.spyOn(composition, "compose").mockResolvedValueOnce(fakeSession("bell"));
    vi.stubGlobal("matchMedia", () => ({ matches: reduced }));
    const writeText = vi.fn().mockRejectedValueOnce(Error("denied")).mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    vi.useFakeTimers();
    const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    try {
      show("bell");
      await advance(500);
      await advance(500);
      expect(screen.getByText("Trading closed")).toBeTruthy();
      await advance(2000);
      expect(screen.getByText("Drawing the bell")).toBeTruthy();
      expect(screen.queryByText("Copy result")).toBeNull();
      await advance(1250);
      expect(screen.queryByText(/Storm pays [0-9]/)).toBeNull();
      await advance(500);
      expect(screen.getByText("Bell · 106s")).toBeTruthy();
      expect(screen.queryByText(/Bell struck/)).toBeNull();
      expect(document.querySelector(".holding")).toBeNull();
      expect(!!document.querySelector("[data-bolt=true]")).toBe(!reduced);
      expect(!!screen.queryByText("Copy result")).toBe(reduced);
      await advance(1000);
      const copy = screen.getByRole("button", { name: "Copy result" });
      await act(async () => fireEvent.click(copy));
      expect(screen.getByText("Copy failed")).toBeTruthy();
      await act(async () => fireEvent.click(copy));
      expect(screen.getByText("Copied")).toBeTruthy();
      const gain = screen.getByText(/^Your payout/).textContent?.match(/\((\+[\d,.]+)\)/)?.[1];
      expect(gain).toBeTruthy();
      expect(writeText).toHaveBeenLastCalledWith(
        `I read the storm right: ${gain} DEW on VolGarden, season 4. Guess how hard it shakes → ${location.origin}`,
      );
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each(["idle", "result", "live"] as const)("gives a plain payout quote in %s", async (mode) => {
  show(mode);
  await screen.findByText("Practice feed");
  const order = screen.getByRole("button", { name: /It will shake/ });
  expect(order.textContent).toMatch(/pays up to [\d,.]+\u00a0DEW/i);
  expect(order.textContent?.includes("if it ended now")).toBe(mode === "live");
});

it("shows the current countdown only while the tab is hidden", async () => {
  const title = document.title;
  show("live");
  await screen.findByText("Practice feed");
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  fireEvent(document, new Event("visibilitychange"));
  await waitFor(() => expect(document.title).toMatch(/^\d+s left · VolGarden$/));
  hidden.mockReturnValue(false);
  fireEvent(document, new Event("visibilitychange"));
  expect(document.title).toBe(title);
});

it("rings silently after five unclaimed seconds, once across tabs and reloads", async () => {
  const composition = await import("./composition");
  const { fakeSession, sample } = await import("./fake");
  const session = fakeSession("live");
  const account = await session.device(true);
  if (!account) throw Error();
  await account.game.actions.join(account.owner);
  const ring = vi.spyOn(account.game.actions, "ringBell").mockRejectedValue(Error("keeper won"));
  const ended = sample(1200);
  let current = { ...ended, lastAt: ended.lastAt + 4n };
  let online = true;
  session.feed.subscribe = (push, status) => {
    const publish = () => {
      status(online ? "online" : "reconnecting");
      push({ market: current, slot: 1n });
    };
    publish();
    const timer = setInterval(publish, 100);
    return () => clearInterval(timer);
  };
  vi.spyOn(composition, "compose").mockResolvedValue(session);
  vi.useFakeTimers();
  const advance = () => act(() => vi.advanceTimersByTimeAsync(500));
  try {
    show("live");
    await advance();
    await advance();
    expect(screen.getByText("1,000.00 DEW")).toBeTruthy();
    expect(ring).not.toHaveBeenCalled();
    current = { ...current, lastAt: ended.lastAt + 5n };
    online = false;
    await advance();
    expect(screen.getByText(/No fresh data/)).toBeTruthy();
    expect(ring).not.toHaveBeenCalled();
    online = true;
    show("live");
    await advance();
    await advance();
    expect(ring).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).toBeNull();
    cleanup();
    show("live");
    await advance();
    await advance();
    expect(ring).toHaveBeenCalledTimes(1);
    current = { ...current, seasonId: 2n, bellRequestedAt: ended.lastAt };
    await advance();
    current = { ...current, seasonId: 3n, phase: "drawing", bellRequestedAt: 0n };
    await advance();
    expect(ring).toHaveBeenCalledTimes(1);
    current = { ...current, seasonId: 4n, phase: "live" };
    await advance();
    expect(ring).toHaveBeenCalledTimes(2);
    cleanup();
    current = { ...current, seasonId: 5n };
    const device = vi.spyOn(session, "device").mockResolvedValue(undefined);
    show("live");
    await advance();
    await advance();
    expect(device).toHaveBeenCalledWith(false, expect.any(Function));
    expect(device).toHaveBeenCalledTimes(1);
    expect(ring).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["result", "void"])("explains the next buy on both orders after %s", async (mode) => {
  show(mode);
  await screen.findByText("Practice feed");
  expect(screen.getAllByText("Opens season 2")).toHaveLength(2);
  expect(screen.getAllByText(/^pays up to [\d,.]+ DEW$/)).toHaveLength(2);
  expect(screen.queryByText("Quote unavailable")).toBeNull();
});

it("keeps the next season visible while the opening price is stale", async () => {
  const composition = await import("./composition");
  const { fakeSession } = await import("./fake");
  const session = fakeSession("result");
  const snapshot = await session.feed.snapshot();
  session.feed.subscribe = (push, status) => {
    status("online");
    const m = snapshot.market;
    push({ ...snapshot, market: { ...m, meter: { ...m.meter, publishedAt: 0n } } });
    return () => {};
  };
  vi.spyOn(composition, "compose").mockResolvedValueOnce(session);
  show("result");
  await screen.findByText("Waiting for a fresh price.");
  expect(screen.getAllByText("Opens season 2")).toHaveLength(2);
  expect(screen.queryByText("Quote unavailable")).toBeNull();
  expect(screen.queryByText(/pays up to/i)).toBeNull();
});

it("keeps the trade receipt through the draw and clears it at settlement", async () => {
  const composition = await import("./composition");
  const { fakeSession } = await import("./fake");
  vi.spyOn(composition, "compose").mockResolvedValueOnce(fakeSession("live"));
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  vi.useFakeTimers();
  const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  try {
    show("live");
    await advance(500);
    fireEvent.click(screen.getByRole("button", { name: /^Play\s*\+/ }));
    await advance(250);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /It will settle/ })));
    expect(screen.getByText(/Bought .* calm shares/)).toBeTruthy();
    await advance(62000);
    expect(screen.getByText("Drawing the bell")).toBeTruthy();
    expect(screen.getByText(/Bought .* calm shares/)).toBeTruthy();
    await advance(2000);
    expect(screen.getByText(/Storm pays [0-9]/)).toBeTruthy();
    expect(screen.queryByText(/Bought/)).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /It will shake/ })));
    expect(screen.getByText(/Bought .* storm shares/)).toBeTruthy();
    await advance(500);
    expect(screen.getByText("Trading open")).toBeTruthy();
    expect(screen.getByText(/Bought .* storm shares/)).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it("retires the remaining hints ten seconds after the first confirmed trade", async () => {
  await play("live");
  await screen.findByText("1,000.00 DEW");
  vi.useFakeTimers();
  try {
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /It will shake/ })));
    expect(screen.getByText(/Bought/)).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(5000));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /It will settle/ })));
    await act(() => vi.advanceTimersByTimeAsync(4999));
    expect(screen.getByText(/Tall spikes/)).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(screen.queryByText(/Tall spikes|Trade the gap/)).toBeNull();
    expect(localStorage.getItem("vg:strip")).toBe("seen");
    expect(localStorage.getItem("vg:scale")).toBe("seen");
  } finally {
    vi.useRealTimers();
  }
});

it("opens the proof without a live market connection", async () => {
  const request = vi.spyOn(globalThis, "fetch").mockRejectedValue(Error("offline"));
  history.replaceState(null, "", "/proof");
  render(<App />);
  expect(await screen.findByRole("heading", { name: /Season evidence/i })).toBeTruthy();
  expect(request).not.toHaveBeenCalled();
});

it("M3-24 shares one frame loop and paints only visible canvases", async () => {
  const { fakeSession, sample } = await import("./fake");
  const { Scene } = await import("./scene");
  const { observe } = await import("./model");
  const players = await fakeSession("live").positions();
  const m = sample(400);
  const tape = { current: observe(undefined, m) };
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const frames = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.stubGlobal("requestAnimationFrame", (paint: FrameRequestCallback) => {
    frames.set(++id, paint);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (key: number) => frames.delete(key));
  const frame = () => {
    const painting = [...frames.values()];
    frames.clear();
    for (const paint of painting) paint(id * 40);
  };
  let change = () => {};
  const media = {
    matches: false,
    addEventListener(_: string, callback: () => void) {
      change = callback;
    },
    removeEventListener() {},
  };
  vi.stubGlobal("matchMedia", () => media);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const visibility = new Map<Element, IntersectionObserverCallback>();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(private callback: IntersectionObserverCallback) {}
      observe(element: Element) {
        visibility.set(element, this.callback);
      }
      disconnect() {}
      unobserve(element: Element) {
        visibility.delete(element);
      }
    },
  );
  vi.stubGlobal(
    "Path2D",
    class {
      ellipse() {}
    },
  );
  const sources: HTMLCanvasElement[] = [];
  const strokes = vi.fn();
  const painted = new Set<HTMLCanvasElement>();
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 390, 400),
  );
  vi.mocked(HTMLCanvasElement.prototype.getContext).mockImplementation(function (
    this: HTMLCanvasElement,
  ) {
    return new Proxy(
      {
        canvas: this,
        drawImage: (source: HTMLCanvasElement) => {
          painted.add(this);
          sources.push(source);
        },
        stroke: () => {
          if (this.isConnected) strokes();
        },
      },
      {
        get: (target, key) => Reflect.get(target, key) ?? (() => {}),
      },
    ) as unknown as CanvasRenderingContext2D;
  });
  const view = render(
    <Scene mode="trade" m={m} tape={tape} players={players} scanFailed={false} />,
  );
  const canvases = view.container.querySelectorAll("canvas");
  expect(canvases.length).toBe(1);
  const canvas = canvases[0];
  function intersect(target: Element, isIntersecting: boolean) {
    visibility.get(target)?.(
      [{ target, isIntersecting } as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
  }
  intersect(canvas, false);
  expect(frames.size).toBe(0);
  expect(painted.size).toBe(0);
  intersect(canvas, true);
  expect(frames.size).toBe(1);
  frame();
  expect(painted.has(canvas)).toBe(true);
  const sprites = sources.slice(1);
  expect(new Set(sprites).size).toBe(4);
  expect(sprites.every((sprite) => sprite.width < canvas.width)).toBe(true);
  sources.length = 0;
  strokes.mockClear();
  const storm = { ...sample(401), sumSq: m.strike * 200n };
  tape.current = observe(tape.current, storm);
  frame();
  expect(sources.slice(1)).toHaveLength(sprites.length);
  for (const [i, sprite] of sprites.entries()) expect(sources[i + 1]).toBe(sprite);
  // One trace, twenty tip rays, and a bounded number of rain strokes.
  expect(strokes.mock.calls.length).toBeLessThan(40);
  painted.clear();
  frame();
  expect(painted.size).toBe(0);
  hidden.mockReturnValue(true);
  fireEvent(document, new Event("visibilitychange"));
  expect(frames.size).toBe(0);
  tape.current = observe(tape.current, sample(401));
  intersect(canvas, true);
  frame();
  expect(painted.size).toBe(0);
  hidden.mockReturnValue(false);
  fireEvent(document, new Event("visibilitychange"));
  frame();
  expect(painted.has(canvas)).toBe(true);
  media.matches = true;
  change();
  expect(frames.size).toBe(0);
  painted.clear();
  tape.current = observe(tape.current, sample(402));
  view.rerender(<Scene mode="trade" m={tape.current.market} tape={tape} players={players} />);
  expect(painted.has(canvas)).toBe(true);
  expect(frames.size).toBe(0);
  painted.clear();
  view.rerender(<Scene mode="trade" m={tape.current.market} tape={tape} players={players} />);
  expect(painted.size).toBe(0);
  view.unmount();
  expect(frames.size).toBe(0);
});

it.each([
  ["storm-win", "storm", false],
  ["calm-win", "calm", false],
  ["both-win", "both", false],
  ["loss", "", false],
  ["storm-win", "storm", true],
  ["calm-win", "calm", true],
] as const)(
  "paints %s after the flash through harvest (effect %s, reduced %s)",
  async (mode, effect, reduced) => {
    const { fakeSession } = await import("./fake");
    const composition = await import("./composition");
    const session = fakeSession(mode);
    vi.spyOn(composition, "compose").mockResolvedValue(session);
    vi.useFakeTimers();
    const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    const paint = spyOnGarden(reduced);
    const { sources } = paint;
    try {
      show(mode);
      const canvas = document.querySelector("canvas");
      if (!canvas) throw Error("Missing garden");
      await advance(500);
      await advance(500);
      expect(canvas.dataset.animating).toBe("false");
      expect(canvas.dataset.win).toBe("");
      await advance(3750);
      if (!reduced) {
        expect(document.querySelector(".paper")).toBeTruthy();
        await advance(270);
        expect(canvas.dataset.win).toBe("");
        await advance(20);
      }
      await advance(100);
      expect(canvas.dataset.win).toBe(effect);
      expect(canvas.dataset.animating).toBe(String(!reduced && !!effect));
      expect(document.querySelector(".result b")?.textContent).toContain(effect ? "+" : "−");
      await advance(3600);
      await advance(1200);
      expect(document.querySelector(".result b")?.textContent).toContain("Your season");
      expect(document.querySelector(".plant.own")).toBeTruthy();
      expect(canvas.dataset.animating).toBe("false");
      expect(canvas.dataset.win).toBe(effect);
      paint.reset();
      await advance(250);
      await advance(50);
      const last = sources.findLastIndex((source) => source.width === 1440);
      expect(last).toBeGreaterThanOrEqual(0);
      const frame = sources.slice(last + 1);
      expect(frame.filter((s) => s.width === 40 && s.height === 64)).toHaveLength(
        effect === "storm" || effect === "both" ? 40 : 0,
      );
      expect(frame.filter((s) => s.width === 80 && s.height === 80)).toHaveLength(
        effect === "calm" || effect === "both" ? 6 : 0,
      );
      expect(paint.strokes()).toBe(0);
      await act(async () =>
        fireEvent.click(screen.getByRole("button", { name: /It will settle/ })),
      );
      await advance(500);
      await advance(100);
      expect(canvas.dataset.win).toBe("");
      expect(document.querySelector(".phase")?.textContent).toBe("Trading open");
    } finally {
      vi.useRealTimers();
    }
  },
);

function spyOnGarden(reduced: boolean) {
  const sources: HTMLCanvasElement[] = [];
  let vectors = 0;
  vi.stubGlobal("matchMedia", () => ({
    matches: reduced,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(private callback: IntersectionObserverCallback) {}
      observe() {
        this.callback(
          [{ isIntersecting: true } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        );
      }
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "Path2D",
    class {
      ellipse() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.classList.contains("scene")
      ? new DOMRect(0, 0, 1440, 520)
      : new DOMRect(0, 0, 400, 180);
  });
  vi.mocked(HTMLCanvasElement.prototype.getContext).mockImplementation(function (
    this: HTMLCanvasElement,
  ) {
    return new Proxy(
      {
        canvas: this,
        drawImage: (source: HTMLCanvasElement) => {
          if (!this.isConnected) return;
          sources.push(source);
        },
        stroke: () => {
          if (!this.isConnected) vectors++;
        },
      },
      { get: (target, key) => Reflect.get(target, key) ?? (() => {}) },
    ) as unknown as CanvasRenderingContext2D;
  });
  return {
    sources,
    strokes: () => vectors,
    reset: () => {
      vectors = 0;
      sources.length = 0;
    },
  };
}

it("reuses cut artwork through a five-flower buy, accepts a second order and snaps on resize", async () => {
  const { fakeSession } = await import("./fake");
  const composition = await import("./composition");
  const session = fakeSession("storm");
  vi.spyOn(composition, "compose").mockResolvedValue(session);
  vi.useFakeTimers();
  const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const paint = spyOnGarden(false);
  try {
    show("storm");
    const canvas = document.querySelector("canvas");
    if (!canvas) throw Error("Missing garden");
    await advance(500);
    fireEvent.click(screen.getByRole("button", { name: /^Play/ }));
    await advance(500);
    await advance(100);
    expect(canvas.dataset.animating).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: /^Max$/ }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /It will shake/ })));
    await advance(70);
    expect(canvas.dataset.animating).toBe("true");
    expect(document.querySelector(".plant[style*=translateX]")).toBeTruthy();
    paint.reset();
    await advance(650);
    expect(paint.strokes()).toBe(0);
    const last = paint.sources.findLastIndex((source) => source.width === 1440);
    const parts = paint.sources.slice(last + 1);
    // Five stems, twenty leaves and five unfolding heads from one sheet.
    expect(parts.filter((source) => source === parts.at(-1))).toHaveLength(30);
    expect(document.querySelector(".plant[style*=translateX]")).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /Sell/ })));
    await advance(50);
    expect(document.querySelector(".plant.own")).toBeNull();
    expect(canvas.dataset.animating).toBe("true");
    fireEvent(window, new Event("resize"));
    await advance(50);
    expect(canvas.dataset.animating).toBe("false");
  } finally {
    vi.useRealTimers();
  }
});

it("rebaselines other players on reconnect, tab return and a gap in successful scans", async () => {
  const { fakeSession, sample } = await import("./fake");
  const composition = await import("./composition");
  const session = fakeSession("live");
  let shares = 1n,
    fail = false,
    slot = 0n;
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  session.positions = async () => {
    if (fail) throw Error("scan delayed");
    return [{ ...emptyPlayer("other"), seasonId: 1n, storm: shares * SHARE }];
  };
  let reconnect = () => {};
  session.feed.subscribe = (push, status) => {
    status("online");
    const tick = () => push({ slot: ++slot, market: sample(300 + Number(slot)) });
    tick();
    reconnect = () => {
      status("reconnecting");
      status("online");
      tick();
    };
    const interval = setInterval(tick, 100);
    return () => clearInterval(interval);
  };
  vi.spyOn(composition, "compose").mockResolvedValue(session);
  vi.useFakeTimers();
  spyOnGarden(false);
  const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  try {
    show("live");
    const canvas = document.querySelector("canvas");
    if (!canvas) throw Error("Missing garden");
    async function scan(ms: number, animated: boolean) {
      shares++;
      await advance(ms - 100);
      await advance(100);
      expect(canvas?.dataset.animating).toBe(String(animated));
    }
    await scan(750, false);
    await scan(1500, true);
    reconnect();
    await scan(1500, false);
    await scan(1500, true);
    hidden.mockReturnValue(true);
    fireEvent(document, new Event("visibilitychange"));
    hidden.mockReturnValue(false);
    fireEvent(document, new Event("visibilitychange"));
    await scan(1500, false);
    fail = true;
    await scan(3000, false);
    fail = false;
    await scan(1500, false);
    await scan(1500, true);
  } finally {
    vi.useRealTimers();
  }
});
