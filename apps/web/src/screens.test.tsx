// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "./main";

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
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
  ["void", /VOID · Fewer than/],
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
  ["refused", /price changed/],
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
  expect(screen.queryAllByText(/×/)).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: /It will shake/ }));
  fireEvent.click(await screen.findByRole("button", { name: /you · Storm/ }));
  expect(screen.getByText(/View owner/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /Sell/ }));
  await screen.findByText(/Sold for/);
  fireEvent.click(screen.getByText("Take your DEW home"));
  fireEvent.change(screen.getByLabelText("Solana address"), {
    target: { value: "11111111111111111111111111111111" },
  });
  fireEvent.change(screen.getByLabelText("DEW amount"), { target: { value: "20" } });
  fireEvent.click(screen.getByRole("button", { name: /Send DEW/ }));
  await waitFor(() => expect(document.body.textContent).toContain("20.00 DEW sent"));
  expect(
    (screen.getByRole("button", { name: /It will settle/ }) as HTMLButtonElement).disabled,
  ).toBe(false);
});

it("falls back to the captured stream without enabling a device or labelling it live", async () => {
  const { capture, encode } = await import("./recording");
  const { fakeSession } = await import("./fake");
  const session = fakeSession("live");
  const log = capture(session);
  log.append(await session.feed.snapshot(), 0, await session.positions());
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValueOnce(Error("offline"))
    .mockResolvedValueOnce(new Response(encode(log.data)));
  show("");
  await screen.findByText(/Recorded season, not live/);
  expect(fetch.mock.calls.map((args) => args[0])).toEqual(["/api/config", "/season.json"]);
  expect(screen.queryByText("Live")).toBeNull();
  expect((screen.getAllByRole("button", { name: /^Play/ })[0] as HTMLButtonElement).disabled).toBe(
    true,
  );
  expect(await screen.findAllByText("bot")).toHaveLength(8);
});

it("restores an interrupted withdrawal without automatically joining or starting another payment", async () => {
  const composition = await import("./composition");
  const { fakeSession } = await import("./fake");
  const session = fakeSession("live");
  const account = await session.device(true);
  if (!account) throw Error();
  await account.game.actions.join(account.owner);
  const rejoin = vi.spyOn(account.game.actions, "rejoin");
  const withdraw = vi.spyOn(account.game.actions, "withdraw");
  const destination = "11111111111111111111111111111111";
  await account.journal.save({
    stage: "rejoin",
    id: "saved",
    owner: account.owner,
    destination,
    amount: 20000000n,
    rejoin: true,
  });
  vi.spyOn(composition, "compose").mockResolvedValueOnce(session);
  show("live");
  const button = await screen.findByRole("button", { name: /Resume withdrawal/ });
  expect(rejoin).not.toHaveBeenCalled();
  fireEvent.click(button);
  await screen.findByText(/20.00 DEW sent/);
  expect(withdraw).not.toHaveBeenCalled();
});

it("shows season and all-time ranks and remembers mute", async () => {
  show("live");
  await screen.findByText("Practice feed");
  fireEvent.click(screen.getByRole("button", { name: "Mute" }));
  expect(localStorage.getItem("vg:mute")).toBe("yes");
  fireEvent.click(
    screen.getAllByText("Leaderboard").find((el) => el.tagName === "SUMMARY") as HTMLElement,
  );
  await screen.findByText("Aster · bot");
  fireEvent.click(screen.getByText("All-time"));
  expect(screen.getByText("All-time").getAttribute("aria-pressed")).toBe("true");
});

it.each(["idle", "result", "live"] as const)("gives a plain payout quote in %s", async (mode) => {
  show(mode);
  await screen.findByText("Practice feed");
  const order = screen.getByRole("button", { name: /It will shake/ });
  expect(order.textContent).toMatch(/Pays up to [\d,.]+ DEW/);
  expect(order.textContent?.includes("if it ended now")).toBe(mode === "live");
});

it("shows the current countdown only while the tab is hidden", async () => {
  const title = document.title;
  show("live");
  await screen.findByText("Practice feed");
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  fireEvent(document, new Event("visibilitychange"));
  expect(document.title).toMatch(/^\d+s left · VolGarden$/);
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
