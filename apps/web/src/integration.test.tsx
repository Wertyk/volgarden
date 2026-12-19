// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { GameError } from "@volgarden/application";
import { quoteBuy, quoteSell, SHARE } from "@volgarden/domain";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as composition from "./composition";
import { checkCapacity, post } from "./device";
import { fakeSession, sample } from "./fake";
import { App } from "./main";
import { card, format } from "./model";

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const click = (name: string | RegExp) =>
  act(async () => fireEvent.click(screen.getByRole("button", { name })));
async function setup(joined = true) {
  const session = fakeSession("live");
  const account = await session.device(true);
  if (!account) throw Error();
  vi.spyOn(composition, "compose").mockResolvedValue(session);
  const { owner, game, journal } = account;
  const { actions, store } = game;
  if (joined) {
    const join = actions.join(owner);
    await advance(150);
    await join;
  }
  const show = async () => {
    render(<App />);
    await advance(300);
    await advance(0);
  };
  return { session, owner, actions, store, journal, show, game };
}

it("protects the full displayed buy and sell outputs even if the fresh quote improved", async () => {
  const { owner, actions, store, show } = await setup();
  const { market, player } = await store.tradeState(owner);
  const buy = vi.spyOn(actions, "buy");
  const sell = vi.spyOn(actions, "sell");
  await show();
  const stake = 10n * SHARE;
  const shown = quoteBuy(market, player, market.lastAt, "storm", stake);
  if (!shown.ok) throw Error();
  vi.spyOn(store, "tradeState").mockResolvedValueOnce({
    player,
    market: { ...market, stormReserve: market.stormReserve + 500n * SHARE },
  });
  await click(/It will shake/);
  expect(buy).toHaveBeenCalledWith(owner, "storm", stake, (shown.out * 99n) / 100n);
  await advance(300);
  const state = await store.tradeState(owner);
  const shares = state.player.storm;
  const sale = quoteSell(state.market, state.player, state.market.lastAt, "storm", shares);
  if (!sale.ok) throw Error();
  expect(screen.getByText(/Sell ·/).textContent).toContain(format(sale.out));
  vi.spyOn(store, "tradeState").mockResolvedValueOnce({
    player: state.player,
    market: { ...state.market, stormReserve: state.market.stormReserve - 500n * SHARE },
  });
  await click(/Sell ·/);
  expect(sell).toHaveBeenCalledWith(owner, "storm", shares, (sale.out * 99n) / 100n);
});

it("refreshes the on-screen quote when the displayed minimum stops submission", async () => {
  const { session, owner, actions, store, show } = await setup();
  const { market, player } = await store.tradeState(owner);
  const fresh = { ...market, stormReserve: market.stormReserve - 500n * SHARE };
  const buy = vi.spyOn(actions, "buy");
  await show();
  vi.spyOn(store, "tradeState").mockResolvedValue({ market: fresh, player });
  vi.spyOn(session.feed, "snapshot").mockResolvedValue({ market: fresh, slot: 100n });
  await click(/It will shake/);
  expect(buy).not.toHaveBeenCalled();
  expect(screen.getByRole("alert").textContent).toBe("The price moved. Check the new price.");
  const quote = card(fresh, player, "storm", 10n * SHARE);
  const order = screen.getByRole("button", { name: /It will shake/ });
  expect(order.textContent).toContain(format(quote.out));
  // Older subscription frames are still in flight after the HTTP read.
  await advance(300);
  expect(order.textContent).toContain(format(quote.out));
});

it("shares elapsed chain time with the trade check between screen refreshes", async () => {
  const { session, owner, actions, store, game, show } = await setup();
  const market = sample(890);
  let elapsed = 0;
  game.clock.elapsedMs = () => elapsed;
  session.feed.subscribe = (push, status) => {
    status("online");
    push({ market, slot: 1n });
    return () => {};
  };
  const { player } = await store.tradeState(owner);
  vi.spyOn(store, "tradeState").mockResolvedValue({ market, player });
  const buy = vi.spyOn(actions, "buy");
  await show();
  expect(screen.getByText("1s left")).toBeTruthy();
  elapsed = 1001;
  await click(/It will shake/);
  expect(buy).not.toHaveBeenCalled();
  expect(screen.getByRole("alert").textContent).toContain("Trading has closed");
  await advance(250);
  expect(screen.getByText("Trading closed")).toBeTruthy();
});

it("shows even a 13 ms recorded draw before striking the recorded second", async () => {
  const { capture, decode, encode, replay } = await import("./recording");
  const recording = capture(fakeSession("live"));
  recording.append({ market: sample(1199), slot: 1n }, 0);
  recording.append(await fakeSession("drawing").feed.snapshot(), 300);
  recording.append(await fakeSession("result").feed.snapshot(), 313);
  vi.spyOn(composition, "compose").mockResolvedValue(replay(decode(encode(recording.data))));
  render(<App />);
  await advance(250);
  await advance(250);
  expect(document.querySelector(".phase")?.textContent).toContain("Drawing the bell");
  expect(screen.queryByText(/Storm pays [0-9]/)).toBeNull();
  await advance(500);
  expect(screen.getByText("Bell struck at 106s")).toBeTruthy();
  await advance(800);
  expect(screen.getByText(/Storm pays [0-9]/)).toBeTruthy();
  expect(screen.getByText("Recorded season, not live")).toBeTruthy();
});

const destination = "11111111111111111111111111111111";
async function requestCash() {
  fireEvent.click(screen.getByText("Take your DEW home"));
  fireEvent.change(screen.getByLabelText("Solana address"), { target: { value: destination } });
  fireEvent.change(screen.getByLabelText("DEW amount"), { target: { value: "123.45" } });
  await click("Send DEW");
}

it("checks capacity before exit and leaves trading enabled when withdrawals are unavailable", async () => {
  const { actions, show, journal } = await setup();
  const get = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ withdraw: false }));
  actions.validateDestination = checkCapacity;
  const exit = vi.spyOn(actions, "exit");
  await show();
  await requestCash();
  expect(get).toHaveBeenCalledWith(
    "/api/capacity",
    expect.objectContaining({ method: "GET", cache: "no-store" }),
  );
  expect(exit).not.toHaveBeenCalled();
  expect(screen.getByRole("alert").textContent).toContain("Withdrawals are unavailable");
  expect(screen.queryByText(/sponsor is out/)).toBeNull();
  expect(screen.getByText("1,000.00 DEW")).toBeTruthy();
  expect(
    (screen.getByRole("button", { name: /It will shake/ }) as HTMLButtonElement).disabled,
  ).toBe(false);
  expect((await journal.load())?.cancelled).toBe(true);
});

it.each([
  ["destination", 400, /wallet address/],
  ["invalid", 400, /request is invalid/i],
  ["limit", 429, /limit reached.*39 seconds/i],
  ["sponsor", 503, /The sponsor is out of SOL/],
] as const)(
  "maps %s to a definite refusal, allows cancellation after reload and returns without paying",
  async (code, status, copy) => {
    const { actions, show, journal } = await setup();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({ error: code, retryAfterSeconds: 39 }, { status }),
    );
    const error = await post("withdraw", { transaction: "packet" }).catch((e) => e);
    expect(error).toBeInstanceOf(GameError);
    expect(error.code).toBe(code);
    const withdraw = vi
      .spyOn(actions, "withdraw")
      .mockImplementationOnce(async (_owner, _destination, _amount, save) => {
        await save({ signature: "prepared", lastValidBlockHeight: 20n, blockhash: "first" });
        throw error;
      });
    const rejoin = vi.spyOn(actions, "rejoin");
    await show();
    await requestCash();
    expect((await journal.load())?.pending).toBeUndefined();
    expect((await journal.load())?.usedBlockhashes).toEqual(["first"]);
    expect(screen.getByRole("alert").textContent).toMatch(copy);
    expect(document.body.textContent?.includes("The sponsor is out of SOL")).toBe(
      code === "sponsor",
    );
    cleanup();
    await show();
    expect(screen.getByRole("alert").textContent).toMatch(copy);
    expect(screen.getByRole("button", { name: /Change address|Edit withdrawal/ })).toBeTruthy();
    await click("Back to the garden");
    expect((await journal.load())?.cancelled).toBe(true);
    expect(screen.getByText("1,000.00 DEW")).toBeTruthy();
    expect(rejoin).toHaveBeenCalledTimes(1);
    cleanup();
    await show();
    expect(screen.queryByText(/DEW sent/)).toBeNull();
    expect(withdraw).toHaveBeenCalledTimes(1);
  },
);

it("corrects a rejected request under a new ID with the original amount", async () => {
  const { actions, show, journal } = await setup();
  const withdraw = vi
    .spyOn(actions, "withdraw")
    .mockRejectedValueOnce(new GameError("destination", "Enter a wallet address."));
  await show();
  await requestCash();
  const old = await journal.load();
  await click("Change address");
  expect(screen.queryByText(/DEW sent/)).toBeNull();
  const target = "Dc7M11111111111111111111111111111111111112RJ";
  fireEvent.change(screen.getByLabelText("Solana address"), { target: { value: target } });
  await click("Send DEW");
  expect(screen.getByText(/123.45 DEW sent/)).toBeTruthy();
  expect(screen.getByTitle(target)).toBeTruthy();
  expect(withdraw).toHaveBeenCalledTimes(2);
  const current = await journal.load();
  expect(current?.id).not.toBe(old?.id);
  expect(current?.completedIds).toContain(old?.id);
});

it.each(["pending", "network"] as const)(
  "waits to reconcile %s with the original signature even across reload",
  async (code) => {
    const { actions, show, journal } = await setup();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json(
        { error: code, retryAfterSeconds: 3 },
        { status: code === "pending" ? 409 : 503 },
      ),
    );
    const send = actions.withdraw.bind(actions);
    const withdraw = vi.spyOn(actions, "withdraw").mockImplementationOnce(async (...args) => {
      await send(...args);
      await post("withdraw", { transaction: "packet" });
    });
    const status = vi.spyOn(actions, "status");
    await show();
    await requestCash();
    expect((await journal.load())?.pending?.signature).toBe("practicePayment");
    expect(screen.getByRole("alert").textContent).toMatch(
      code === "pending" ? /still being processed/i : /network/i,
    );
    expect(
      screen.queryByText(/sponsor is out|DEW sent|Back to the garden|Retry withdrawal/),
    ).toBeNull();
    await advance(1000);
    cleanup();
    await show();
    await advance(1699);
    expect(status).not.toHaveBeenCalled();
    await advance(1);
    expect(status).toHaveBeenCalledWith(
      "base",
      expect.objectContaining({ signature: "practicePayment" }),
      expect.any(Number),
    );
    expect(withdraw).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/123.45 DEW sent/)).toBeTruthy();
    expect(screen.getByText("876.55 DEW")).toBeTruthy();
  },
);

it("restores a player on reload even if the first two lookups time out", async () => {
  const { store, show, actions } = await setup();
  const locate = vi
    .spyOn(store, "locate")
    .mockRejectedValueOnce(Error("offline"))
    .mockRejectedValueOnce(Error("timeout"));
  const join = vi.spyOn(actions, "join");
  await show();
  expect(screen.queryByRole("alert")).toBeNull();
  await advance(1000);
  expect(locate).toHaveBeenCalledTimes(3);
  expect(join).not.toHaveBeenCalled();
  expect(screen.getByText("1,000.00 DEW")).toBeTruthy();
});

it("keeps the leaderboard open through a failed scan and shows the next result", async () => {
  const { store, show } = await setup();
  const scan = vi.spyOn(store, "leaderboard").mockRejectedValueOnce(Error("timeout"));
  await show();
  const section = screen.getByText("Leaderboard", { selector: "summary" }).closest("details");
  if (!section) throw Error("Missing leaderboard");
  await act(async () => {
    section.open = true;
    fireEvent(section, new Event("toggle"));
  });
  expect(scan).toHaveBeenCalledOnce();
  expect(screen.queryByText("Rankings unavailable.")).toBeNull();
  await advance(500);
  expect(screen.getByRole("table")).toBeTruthy();
  expect(scan).toHaveBeenCalledTimes(2);
});

it("recovers a receipt link after a failed history lookup without paying again", async () => {
  const { actions, session, journal, owner, show } = await setup();
  const account = await session.device(false);
  if (!account) throw Error();
  const findPayment = vi.fn().mockRejectedValueOnce(Error("timeout")).mockResolvedValue("original");
  vi.spyOn(session, "device").mockResolvedValue({ ...account, findPayment });
  const withdraw = vi.spyOn(actions, "withdraw");
  await journal.save({
    id: "paid",
    stage: "done",
    owner,
    destination,
    amount: SHARE,
    rejoin: true,
  });
  await show();
  expect(screen.getByText(/1.00 DEW sent/)).toBeTruthy();
  await advance(500);
  expect(screen.getByRole("link", { name: /transaction/i }).getAttribute("href")).toContain(
    "/original?",
  );
  expect(withdraw).not.toHaveBeenCalled();
});

it("completes the first lookup after an outage and creates a missing player once", async () => {
  const { actions, show, store } = await setup(false);
  const join = vi.spyOn(actions, "join");
  vi.spyOn(store, "locate")
    .mockRejectedValueOnce(Error("offline"))
    .mockRejectedValueOnce(Error("offline"))
    .mockRejectedValueOnce(Error("offline"));
  await show();
  await click(/^Play\s*\+/);
  await advance(500);
  expect(join).not.toHaveBeenCalled();
  expect(screen.getByRole("alert").textContent).toMatch(/again in 3 seconds/i);
  await advance(3200);
  expect(join).toHaveBeenCalledOnce();
  expect(screen.getByText("1,000.00 DEW")).toBeTruthy();
});

it("checks again without a click or another send after the whole join wait fails", async () => {
  const { actions, game, store, show } = await setup(false);
  let now = 0;
  game.clock.nowMs = () => now;
  game.clock.sleep = async (ms) => {
    now += ms;
  };
  const join = vi.spyOn(actions, "join");
  const lookup = vi
    .spyOn(store, "locate")
    .mockResolvedValueOnce({ where: "missing" })
    .mockRejectedValue(Error("RPC timeout"));
  await show();
  await click(/^Play\s*\+/);
  await advance(150);
  expect(now).toBe(60000);
  expect(screen.getByRole("alert").textContent).toMatch(/check.*again in 3 seconds/i);
  lookup.mockRestore();
  await advance(2900);
  expect(screen.queryByText("1,000.00 DEW")).toBeNull();
  await advance(100);
  expect(screen.getByText("1,000.00 DEW")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(join).toHaveBeenCalledOnce();
});

it("only reads after a lost join reply even when the new account is still missing", async () => {
  const { actions, show, store } = await setup(false);
  const locate = vi.spyOn(store, "locate");
  const join = vi.spyOn(actions, "join").mockRejectedValueOnce(Error("lost reply"));
  await show();
  await click(/^Play\s*\+/);
  expect(screen.getByRole("alert").textContent).toMatch(/check.*again in 3 seconds/i);
  await advance(3500);
  expect(join).toHaveBeenCalledOnce();
  expect(locate).toHaveBeenCalledTimes(2);
});

it("leaves a definite join refusal alone", async () => {
  const { actions, show, store } = await setup(false);
  const join = vi
    .spyOn(actions, "join")
    .mockRejectedValueOnce(new GameError("limit", "Join limit reached."));
  const lookup = vi.spyOn(store, "locate");
  await show();
  await click(/^Play\s*\+/);
  await advance(6000);
  expect(screen.getByRole("alert").textContent).toBe("Join limit reached.");
  expect(join).toHaveBeenCalledOnce();
  expect(lookup).toHaveBeenCalledOnce();
});

it("refreshes confirmed balances after a missed read without repeating a buy or withdrawal", async () => {
  const { owner, actions, store, show, journal } = await setup();
  const buy = vi.spyOn(actions, "buy");
  const pay = vi.spyOn(actions, "withdraw");
  await show();
  const initial = await store.tradeState(owner);
  const refresh = vi
    .spyOn(store, "tradeState")
    .mockResolvedValueOnce(initial)
    .mockRejectedValueOnce(Error("timeout"));
  await click(/It will shake/);
  await advance(500);
  expect(screen.getByText("990.00 DEW")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(buy).toHaveBeenCalledOnce();
  await click(/Sell ·/);
  refresh.mockRejectedValueOnce(Error("timeout"));
  await requestCash();
  await advance(500);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText(/123.45 DEW sent/)).toBeTruthy();
  expect((await journal.load())?.stage).toBe("done");
  expect(pay).toHaveBeenCalledOnce();
});

it("rechecks a pending join on the server's schedule", async () => {
  const { actions, show } = await setup(false);
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({ error: "pending", retryAfterSeconds: 2 }, { status: 409 }),
  );
  const join = vi.spyOn(actions, "join").mockImplementationOnce(async (owner) => {
    await post("join", { owner });
  });
  await show();
  await click(/^Play\s*\+/);
  expect(screen.getByRole("alert").textContent).toMatch(/still being processed/i);
  await advance(1999);
  expect(join).toHaveBeenCalledTimes(1);
  await advance(1);
  expect(join).toHaveBeenCalledTimes(2);
  await advance(200);
  expect(screen.getByText("1,000.00 DEW")).toBeTruthy();
});

it("keeps the receipt while retrying only the return after a network error without a delay", async () => {
  const { actions, show } = await setup();
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({ error: "network" }, { status: 503 }),
  );
  const rejoin = vi.spyOn(actions, "rejoin").mockImplementationOnce(async () => {
    await post("rejoin", { transaction: "packet" });
  });
  const withdraw = vi.spyOn(actions, "withdraw");
  await show();
  await requestCash();
  expect(screen.getByText(/123.45 DEW sent/)).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toContain("5 seconds");
  await advance(4999);
  expect(rejoin).toHaveBeenCalledTimes(1);
  await advance(1);
  expect(rejoin).toHaveBeenCalledTimes(2);
  expect(withdraw).toHaveBeenCalledTimes(1);
  expect(screen.getByText("876.55 DEW")).toBeTruthy();
  expect(screen.getByText(/123.45 DEW sent/)).toBeTruthy();
});

it("retries a failed destination lookup before exiting once", async () => {
  const { actions, show } = await setup();
  actions.validateDestination = vi
    .fn()
    .mockRejectedValueOnce(Error("offline"))
    .mockResolvedValue(undefined);
  const exit = vi.spyOn(actions, "exit");
  await show();
  await requestCash();
  expect(exit).not.toHaveBeenCalled();
  await advance(500);
  expect(actions.validateDestination).toHaveBeenCalledTimes(2);
  expect(exit).toHaveBeenCalledOnce();
  expect(screen.getByText(/123.45 DEW sent/)).toBeTruthy();
});

it("keeps the server's retry time when reading capacity before exit", async () => {
  const { actions, show } = await setup();
  const get = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      Response.json({ error: "network", retryAfterSeconds: 4 }, { status: 503 }),
    )
    .mockResolvedValueOnce(Response.json({ withdraw: true }));
  actions.validateDestination = checkCapacity;
  const exit = vi.spyOn(actions, "exit");
  await show();
  await requestCash();
  await advance(3999);
  expect(exit).not.toHaveBeenCalled();
  expect(get).toHaveBeenCalledOnce();
  await advance(1);
  expect(exit).toHaveBeenCalledOnce();
  expect(screen.getByText(/123.45 DEW sent/)).toBeTruthy();
});

it("keeps manual retry after repeated failed reads before the rollup exit", async () => {
  const { actions, show } = await setup();
  actions.validateDestination = vi
    .fn()
    .mockRejectedValueOnce(Error("offline"))
    .mockRejectedValueOnce(Error("offline"))
    .mockRejectedValueOnce(Error("offline"))
    .mockResolvedValue(undefined);
  const exit = vi.spyOn(actions, "exit");
  await show();
  await requestCash();
  await advance(1000);
  expect(exit).not.toHaveBeenCalled();
  expect(actions.validateDestination).toHaveBeenCalledTimes(3);
  await click("Retry withdrawal");
  expect(exit).toHaveBeenCalledTimes(1);
  expect(screen.getByText(/123.45 DEW sent/)).toBeTruthy();
});

it("keeps a cancelled payment unpaid if the first return fails", async () => {
  const { actions, show } = await setup();
  const withdraw = vi
    .spyOn(actions, "withdraw")
    .mockRejectedValueOnce(new GameError("destination", "Enter a wallet address."));
  const rejoin = vi
    .spyOn(actions, "rejoin")
    .mockRejectedValueOnce(new GameError("sponsor", "The sponsor is out of SOL."));
  await show();
  await requestCash();
  await click("Back to the garden");
  expect(screen.queryByText(/DEW sent/)).toBeNull();
  expect(screen.getByText(/Withdrawal cancelled/)).toBeTruthy();
  expect(
    (screen.getByRole("button", { name: /It will settle/ }) as HTMLButtonElement).disabled,
  ).toBe(true);
  await click("Back to the garden");
  expect(rejoin).toHaveBeenCalledTimes(2);
  expect(withdraw).toHaveBeenCalledTimes(1);
  expect(screen.queryByText(/DEW sent/)).toBeNull();
  expect(screen.getByText("1,000.00 DEW")).toBeTruthy();
});
