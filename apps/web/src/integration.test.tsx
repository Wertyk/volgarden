// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { GameError } from "@volgarden/application";
import { type MarketView, quoteBuy, quoteSell, SHARE } from "@volgarden/domain";
import { createConfig, SOL_USD, SYSTEM_PROGRAM, WIF } from "@volgarden/solana";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as composition from "./composition";
import { checkCapacity, post } from "./device";
import { drawingSecond } from "./drawing";
import { fakeSession, sample } from "./fake";
import { App } from "./main";
import { card, emptyPlayer, format, names, plate } from "./model";
import type { Session } from "./session";
import * as trading from "./trading";

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  localStorage.clear();
  history.replaceState(null, "", "/");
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
  expect(buy).toHaveBeenCalledWith(
    owner,
    "storm",
    stake,
    (shown.out * 99n) / 100n,
    expect.any(Function),
  );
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
  expect(sell).toHaveBeenCalledWith(
    owner,
    "storm",
    shares,
    (sale.out * 99n) / 100n,
    expect.any(Function),
  );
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
  expect(screen.getByText("Bell · 106s")).toBeTruthy();
  expect(screen.queryByText(/Bell struck/)).toBeNull();
  expect(document.querySelector(".paper,[data-bolt=true]")).toBeNull();
  await advance(800);
  expect(screen.getByText(/Storm pays [0-9]/)).toBeTruthy();
  expect(screen.getByText("Recorded season, not live")).toBeTruthy();
});

const destination = "11111111111111111111111111111111";
async function requestCash() {
  fireEvent.click(screen.getByRole("button", { name: "Take your DEW home" }));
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
  await openRankings();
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

function stream(session: Session, initial: MarketView) {
  let slot = 0n;
  let deliver: (market: MarketView, online?: boolean) => void;
  session.mode = "live";
  session.feed.subscribe = (push, status) => {
    deliver = (market, online = true) => {
      status(online ? "online" : "reconnecting");
      push({ market, slot: ++slot });
    };
    deliver(initial);
    return () => {};
  };
  return async (market: MarketView, online = true) => {
    deliver(market, online);
    await advance(250);
  };
}

it("M3-01 waits for a live snapshot before recovery and isolates replay", async () => {
  const { session, journal, owner, actions, show } = await setup();
  await actions.exit(owner, async () => {});
  await journal.save({
    id: "a",
    stage: "waiting",
    owner,
    amount: SHARE,
    destination,
    rejoin: true,
  });
  const pay = vi.spyOn(actions, "withdraw");
  const subscribe = session.feed.subscribe;
  session.feed.subscribe = (_, status) => {
    status("connecting");
    return () => {};
  };
  const device = vi.spyOn(session, "device");
  session.mode = "live";
  vi.spyOn(composition, "recorded").mockResolvedValue(fakeSession("recorded"));
  await show();
  expect(device).not.toHaveBeenCalled();
  await advance(9000);
  expect(screen.getByText("Recorded season, not live")).toBeTruthy();
  expect(pay).not.toHaveBeenCalled();
  expect(document.querySelector(".balance, #cash, .payment, .play")).toBeNull();
  session.feed.subscribe = subscribe;
  await click("Retry devnet");
  await advance(500);
  await advance(0);
  expect(pay).toHaveBeenCalledOnce();
  expect(screen.getByText("999.00 DEW")).toBeTruthy();
});

it.each(["retry", "unmount"])("M3-01 stops before the next send on %s", async (leave) => {
  const { session, journal, owner, actions, store, show } = await setup();
  const publish = stream(session, sample(300));
  const { player } = await store.tradeState(owner);
  const lookup = Promise.withResolvers<{ where: "base"; player: typeof player }>();
  vi.spyOn(store, "locate").mockReturnValueOnce(lookup.promise);
  await journal.save({
    id: "a",
    stage: "waiting",
    owner,
    amount: SHARE,
    destination,
    rejoin: true,
  });
  const pay = vi.spyOn(actions, "withdraw");
  await show();
  expect(screen.getByText(/Step 3 of 5/)).toBeTruthy();
  if (leave === "retry") {
    await publish(sample(301), false);
    vi.mocked(composition.compose).mockResolvedValue(fakeSession("recorded"));
    await click("Retry");
  } else cleanup();
  lookup.resolve({ where: "base", player });
  await advance(500);
  expect(pay).not.toHaveBeenCalled();
  expect((await journal.load())?.stage).toBe("waiting");
  expect(document.querySelector(".balance")).toBeNull();
});

it("M3-01 reconciles a submitted payment after unmount without resending", async () => {
  const { journal, actions, show } = await setup();
  const reply = Promise.withResolvers<void>();
  const send = actions.withdraw;
  const pay = vi.spyOn(actions, "withdraw").mockImplementation(async (...args) => {
    await send(...args);
    await reply.promise;
  });
  const rejoin = vi.spyOn(actions, "rejoin");
  const status = vi.spyOn(actions, "status");
  await show();
  await requestCash();
  cleanup();
  reply.resolve();
  await advance(0);
  expect(rejoin).not.toHaveBeenCalled();
  expect((await journal.load())?.pending?.signature).toBe("practicePayment");
  await show();
  expect(status).toHaveBeenCalledOnce();
  expect(pay).toHaveBeenCalledOnce();
  expect(screen.getByText("876.55 DEW")).toBeTruthy();
});

it("M3-02 reports only net profit after harvest", async () => {
  const { session, store, owner, show } = await setup();
  const { market } = await fakeSession("result").feed.snapshot();
  stream(session, market);
  const player = {
    ...emptyPlayer(owner),
    seasonId: market.seasonId,
    invested: 100n * SHARE,
    proceeds: 101850000n,
  };
  vi.spyOn(store, "locate").mockResolvedValue({ where: "rollup", player });
  await show();
  expect(screen.getByText("Your season · +1.85 DEW")).toBeTruthy();
  expect(screen.queryByText(/Your payout/)).toBeNull();
});

it.each(["InsufficientEscrow", "InvalidPositionCount"])(
  "immediately refreshes a player still showing harvested shares on %s",
  async (reason) => {
    const { session, store, owner, show } = await setup();
    const publish = stream(session, sample(1199));
    const { market } = await fakeSession("result").feed.snapshot();
    const player = { ...emptyPlayer(owner), seasonId: market.seasonId, storm: 10n * SHARE };
    vi.spyOn(store, "locate").mockResolvedValue({ where: "rollup", player });
    const read = Promise.withResolvers<Awaited<ReturnType<typeof store.tradeState>>>();
    const tradeState = vi.spyOn(store, "tradeState").mockReturnValue(read.promise);
    await show();
    expect(tradeState).not.toHaveBeenCalled();
    const result = {
      ...market.results[0],
      stormPpm: 500000n,
      escrow: reason === "InsufficientEscrow" ? 0n : 5n * SHARE,
      openPositions: reason === "InvalidPositionCount" ? 0 : 1,
    };
    const settled = { ...market, results: [result] };
    await publish(settled);
    expect(tradeState).toHaveBeenCalledExactlyOnceWith(owner);
    expect(screen.getByText("Updating your balance…")).toBeTruthy();
    expect(screen.queryByText(/trade isn't available/i)).toBeNull();
    expect(document.querySelectorAll(".order:disabled")).toHaveLength(2);
    expect(document.querySelector(".holding")).toBeNull();
    await publish({ ...settled, lastAt: settled.lastAt + 1n });
    expect(tradeState).toHaveBeenCalledOnce();
    read.resolve({
      market: settled,
      player: { ...player, storm: 0n, balance: 1005n * SHARE, proceeds: 5n * SHARE },
    });
    await advance(0);
    expect(screen.getByText("1,005.00 DEW")).toBeTruthy();
    expect(screen.getByText(/Your season/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /you · Storm · 5.00/ })).toBeTruthy();
    await publish({ ...sample(10), seasonId: 2n });
    expect(screen.queryByRole("button", { name: /you · Storm/ })).toBeNull();
    expect(screen.queryByText("Updating your balance…")).toBeNull();
    expect(document.querySelectorAll(".order:enabled")).toHaveLength(2);
  },
);

it.each([15, 16])("checks chain time after a freeze at the bell (+%is)", async (delay) => {
  const { session, show } = await setup();
  const live = sample(1199);
  const publish = stream(session, live);
  await show();
  await publish(live, false);
  expect(screen.getByText(/Frozen ·/)).toBeTruthy();
  const { market } = await fakeSession("result").feed.snapshot();
  await publish({ ...market, lastAt: market.openedAt + 120n + BigInt(delay) });
  expect(screen.getByText("Bell · 106s")).toBeTruthy();
  expect(!!document.querySelector(".paper[data-bolt=true]")).toBe(delay === 15);
  await publish({ ...market, lastAt: market.openedAt + 137n });
  expect(!!document.querySelector("[data-bolt=true]")).toBe(delay === 15);
});

it("M3-03 uses half a DEW as soon as coverage is impossible", async () => {
  const { session, store, owner, show } = await setup();
  const m = { ...sample(805), coveredSeconds: 61 };
  const publish = stream(session, m);
  const player = { ...emptyPlayer(owner), seasonId: m.seasonId, storm: 10n * SHARE };
  vi.spyOn(store, "locate").mockResolvedValue({ where: "rollup", player });
  await show();
  expect(
    [...document.querySelectorAll(".order small")].filter((el) =>
      el.textContent?.includes("if it ended now"),
    ),
  ).toHaveLength(2);
  await publish({ ...m, lastAt: m.lastAt + 1n });
  expect(screen.queryByText(/too many prices/i)).toBeNull();
  const gap = { ...m, lastAt: m.lastAt + 2n };
  await publish(gap);
  expect(screen.getByText(/too many prices.*both sides will pay 0\.50/i)).toBeTruthy();
  for (const side of ["storm", "calm"] as const) {
    const order = document.querySelector(`.order.${side}`);
    const quote = card(gap, player, side, 10n * SHARE);
    expect(quote.atBell).toBe(quote.out / 2n);
    expect(order?.textContent).toContain(format(quote.out / 2n));
    expect(order?.textContent).not.toMatch(/up to|if it ended now/i);
  }
  expect(document.querySelector(".holding b")?.textContent).toMatch(/5\.00\sDEW/);
  expect(drawingSecond({ ...sample(1200), coveredSeconds: 99 }, false)).toBeNull();
});

it("M3-05 includes the old season harvest in Max and cash out", async () => {
  const { owner, session, store, actions, show } = await setup();
  const settled = (await fakeSession("result").feed.snapshot()).market.results[0];
  const result = { ...settled, stormPpm: 5000n, escrow: 8n * SHARE };
  const market = { ...sample(405), seasonId: 2n, results: [result] };
  stream(session, market);
  const player = { ...emptyPlayer(owner), balance: 0n, seasonId: 1n, storm: 1474949494n };
  vi.spyOn(store, "tradeState").mockResolvedValue({ player, market });
  const locate = vi.spyOn(store, "locate").mockResolvedValue({ where: "rollup", player });
  const buy = vi.spyOn(actions, "buy").mockRejectedValue(new GameError("TradingClosed"));
  const harvest = vi.spyOn(actions, "harvest").mockImplementation(async () => {
    locate.mockResolvedValue({
      where: "rollup",
      player: { ...player, storm: 0n, balance: 7374747n },
    });
  });
  vi.spyOn(actions, "exit").mockRejectedValue(Error("stop after harvest"));
  await show();
  expect(document.querySelector(".holding")?.textContent).toMatch(/season 1/i);
  await click("Max");
  await click(/It will shake/);
  expect(buy).toHaveBeenCalledWith(
    owner,
    "storm",
    7374747n,
    expect.any(BigInt),
    expect.any(Function),
  );
  fireEvent.click(screen.getByRole("button", { name: "Take your DEW home" }));
  fireEvent.change(screen.getByLabelText("Solana address"), { target: { value: destination } });
  fireEvent.change(screen.getByPlaceholderText("Available 7.374747"), {
    target: { value: "7.374747" },
  });
  await click("Send DEW");
  expect(harvest).toHaveBeenCalledOnce();
  expect(actions.exit).toHaveBeenCalledOnce();
});

it("M3-06 allows cancellation after destination reads fail", async () => {
  const { actions, show, journal } = await setup();
  actions.validateDestination = vi.fn().mockRejectedValue(Error("offline"));
  await show();
  await requestCash();
  await advance(600);
  expect(screen.getByRole("alert").textContent).toMatch(/destination/i);
  await click("Back to the garden");
  expect((await journal.load())?.cancelled).toBe(true);
  expect(screen.getByText("1,000.00 DEW")).toBeTruthy();
});

it("M3-07 distinguishes stale prices from a frozen connection", async () => {
  const { session, show } = await setup();
  const m = sample(300);
  const stale = (seconds: bigint) => ({
    ...m,
    lastAt: m.lastAt + seconds,
    meter: { ...m.meter, staleTicks: seconds * 10n },
  });
  const publish = stream(session, stale(6n));
  await show();
  expect(screen.getByText("Price feed paused")).toBeTruthy();
  for (let i = 7n; i <= 11n; i++) {
    await advance(750);
    await publish(stale(i));
  }
  expect(screen.getByText("Price feed paused")).toBeTruthy();
  expect(screen.getByText("49s left")).toBeTruthy();
  const buy = () => screen.getByRole("button", { name: /It will shake/ }) as HTMLButtonElement;
  expect(buy().disabled).toBe(false);
  await publish(sample(500), false);
  await publish(sample(600), false);
  expect(screen.getByText(/Frozen/)).toBeTruthy();
  expect(screen.getByText("49s left")).toBeTruthy();
  expect(document.querySelector(".panel b")?.textContent).toBe("300");
  expect(buy().disabled).toBe(true);
  await publish(sample(610));
  expect(screen.getByText("Live")).toBeTruthy();
  await publish({ ...stale(10n), phase: "idle" });
  expect(screen.getByText("Price feed paused")).toBeTruthy();
  expect(buy().disabled).toBe(true);
  expect(screen.getByText("1,000.00 DEW")).toBeTruthy();
});

it("M3-08 marks positions at net sell quotes and labels pool estimates", async () => {
  const { session, owner, actions, show, store } = await setup();
  await actions.buy(owner, "storm", 1000n * SHARE, 0n);
  const { market, player } = await store.tradeState(owner);
  const publish = stream(session, market);
  const sale = quoteSell(market, player, market.lastAt, "storm", player.storm);
  if (!sale.ok) throw Error();
  await show();
  expect(screen.getByText(`Your position · ${format(sale.out)} DEW`)).toBeTruthy();
  expect(screen.getByText(`P&L ${format(sale.out - player.invested)}`)).toBeTruthy();
  await publish({ ...market, lastAt: market.openedAt + 90n, coveredSeconds: 90, filled: 90 });
  expect(document.querySelector(".holding")?.textContent).toContain("at pool price");
  await openRankings();
  expect(document.querySelector("th:last-child")?.textContent).toContain("at pool price");
});

it("M3-16 warns before emptying a player and starts a new one", async () => {
  const { session, journal, owner, actions, show } = await setup();
  const join = vi.spyOn(actions, "join");
  await show();
  fireEvent.click(screen.getByRole("button", { name: "Take your DEW home" }));
  fireEvent.change(screen.getByLabelText("Solana address"), { target: { value: destination } });
  fireEvent.change(screen.getByLabelText("DEW amount"), { target: { value: "1000" } });
  expect(screen.getByText(/leave this player with 0 DEW/i)).toBeTruthy();
  await click("Send DEW");
  await click("Start again with a new player · +1,000 DEW");
  await advance(200);
  expect(screen.getByText("1,000.00 DEW")).toBeTruthy();
  expect(screen.queryByText(/DEW sent/)).toBeNull();
  const next = await session.device(false);
  expect(next?.owner).not.toBe(owner);
  expect(join).toHaveBeenCalledWith(next?.owner);
  expect(await next?.journal.load()).toBeUndefined();
  expect(await journal.load()).toMatchObject({ owner, stage: "done" });
});

async function openRankings() {
  await click("Leaderboard");
}

it("M3-17 clears the old rankings before the new scan returns", async () => {
  const { session, show, store } = await setup();
  const publish = stream(session, sample(400));
  const scan = vi.spyOn(store, "leaderboard");
  await show();
  await openRankings();
  expect(screen.getByText("Aster · bot", { selector: "td" })).toBeTruthy();
  const next = Promise.withResolvers<never[]>();
  scan.mockReturnValueOnce(next.promise);
  await publish({ ...sample(0), seasonId: 2n });
  expect(screen.queryByText("Aster · bot", { selector: "td" })).toBeNull();
  expect(scan).toHaveBeenCalledTimes(2);
  next.resolve([]);
  await advance(0);
  expect(screen.getByText("No positions yet.")).toBeTruthy();
});

it("M3-19 distinguishes the 0.50 line from the expectation and removes void directions", async () => {
  const { session, show } = await setup();
  const market = sample(360);
  const publish = stream(session, market);
  await show();
  const v = plate(market);
  expect(screen.queryByText("0.50 line")).toBeNull();
  expect(document.querySelector(".linePrice")?.textContent).toBe(
    `${v.line.toFixed(1)} bp pays 0.50 each`,
  );
  expect(document.querySelector(".ruler .strikeLine")?.getAttribute("x1")).toBe("50%");
  expect(document.querySelector("g.expected svg")?.getAttribute("x")).toBe(
    `${50 + 33 * Math.log2((v.expected ?? 0) / v.line)}%`,
  );
  expect(document.querySelector(".ruler circle")?.getAttribute("cx")).toBe(
    `${50 + 33 * Math.log2((v.real ?? 0) / v.line)}%`,
  );
  await publish((await fakeSession("void").feed.snapshot()).market);
  expect(screen.queryByText(/pays more/)).toBeNull();
  expect(
    document.querySelector(".ruler .strikeLine,.ruler g,.ruler .now,.ruler .expected"),
  ).toBeNull();
  expect(screen.getByText(/^both sides pay 0.50$/i)).toBeTruthy();
});

it("M3-20 labels accepted samples as fresh readings", async () => {
  const { show } = await setup();
  await show();
  expect(screen.getByText("Fresh readings").querySelector("b")?.textContent).toMatch(/^57\d$/);
});

it("M3-25 names each sale with side, shares and proceeds", async () => {
  const { actions, owner, store, show } = await setup();
  await actions.buy(owner, "storm", 10n * SHARE, 0n);
  await actions.buy(owner, "calm", 10n * SHARE, 0n);
  const { market, player } = await store.tradeState(owner);
  await show();
  for (const side of ["storm", "calm"] as const) {
    const sale = quoteSell(market, player, market.lastAt, side, player[side]);
    if (!sale.ok) throw Error();
    expect(
      screen.getByRole("button", {
        name: `Sell · ${format(player[side])} ${names[side]} shares for ${format(sale.out)} DEW`,
      }),
    ).toBeTruthy();
  }
});

it("M3-30 waits for the configured trading fee and qualifies the new player grant", async () => {
  const { show, session } = await setup(false);
  const m = sample(200);
  stream(session, { ...m, config: { ...m.config, feePpm: 20000n } });
  const page = render(<App />);
  expect(document.querySelector("#guide")?.textContent).not.toMatch(/\bfee\b/i);
  page.unmount();
  await show();
  expect(document.querySelector("#guide")?.textContent).toMatch(
    /2(?:\.00)?% trading fee.*treasury/i,
  );
  expect(document.querySelector(".play")?.textContent).toMatch(/new player/i);
  expect(document.querySelector(".tradeNote")?.textContent).not.toMatch(/Play for 1,000/);
});

it.each([
  [SOL_USD, "SOL/USD"],
  [WIF, "Cy6K…8A7x"],
] as const)("M3-11 labels the configured price feed as %s", async (feed, label) => {
  const config = await createConfig({ admin: SYSTEM_PROGRAM, feed });
  vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ ...config, bots: [] }));
  const live = await composition.connect();
  const practice = fakeSession("live");
  live.feed = practice.feed;
  live.positions = practice.positions;
  live.device = practice.device;
  vi.spyOn(composition, "compose").mockResolvedValue(live);
  render(<App />);
  await advance(300);
  expect(document.querySelector(".log strong")?.textContent).toBe(label);
  if (feed !== SOL_USD) expect(document.body.textContent).not.toContain("SOL/USD");
});

it("M3-01 abandons a trade during the final quote read", async () => {
  const { store, show, owner, actions } = await setup();
  const state = await store.tradeState(owner);
  const read = Promise.withResolvers<typeof state>();
  vi.spyOn(store, "tradeState").mockReturnValueOnce(read.promise);
  const buy = vi.spyOn(actions, "buy");
  await show();
  await click(/It will shake/);
  cleanup();
  read.resolve(state);
  await advance(0);
  expect(buy).not.toHaveBeenCalled();
});

it("M3-16 keeps the minimum trade playable and respects join limits below it", async () => {
  const { store, show, owner, actions } = await setup();
  const player = { ...emptyPlayer(owner), balance: 10000n };
  vi.spyOn(store, "locate").mockResolvedValueOnce({ where: "rollup", player });
  await show();
  expect(screen.queryByText(/Start again/)).toBeNull();
  cleanup();
  vi.spyOn(store, "locate").mockResolvedValueOnce({
    where: "rollup",
    player: { ...player, balance: 9999n },
  });
  vi.spyOn(actions, "join").mockRejectedValueOnce(new GameError("limit", "Join limit reached."));
  await show();
  await click(/Start again/);
  expect(screen.getByRole("alert").textContent).toBe("Join limit reached.");
  expect(screen.queryByText("1,000.00 DEW")).toBeNull();
});

it("M3-07 holds the displayed balance until the market reconnects", async () => {
  const { session, actions, show } = await setup();
  const publish = stream(session, (await session.feed.snapshot()).market);
  const reply = Promise.withResolvers<void>();
  const buy = actions.buy;
  vi.spyOn(actions, "buy").mockImplementation(async (...args) => {
    const trade = await buy(...args);
    await reply.promise;
    return trade;
  });
  await show();
  await click(/It will shake/);
  await publish(sample(590), false);
  reply.resolve();
  await advance(500);
  expect(screen.getByText("1,000.00 DEW")).toBeTruthy();
  expect(screen.queryByText(/Bought/)).toBeNull();
  await publish(sample(605));
  expect(screen.getByText("990.00 DEW")).toBeTruthy();
});

it("M3-06 distinguishes preparation from an unconfirmed payment", async () => {
  const { actions, show, journal } = await setup();
  vi.spyOn(actions, "withdraw").mockRejectedValueOnce(Error("offline"));
  await show();
  await requestCash();
  expect(screen.getByRole("alert").textContent).toMatch(/prepare the payment/i);
  await click("Back to the garden");
  expect((await journal.load())?.cancelled).toBe(true);
});

it("M3-06 allows cancellation during a scheduled pre-exit retry", async () => {
  const { actions, show, journal } = await setup();
  const exit = vi.spyOn(actions, "exit");
  vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
    Response.json({ error: "network", retryAfterSeconds: 4 }, { status: 503 }),
  );
  actions.validateDestination = checkCapacity;
  await show();
  await requestCash();
  await click("Back to the garden");
  await advance(5000);
  expect((await journal.load())?.cancelled).toBe(true);
  expect(exit).not.toHaveBeenCalled();
});

it("shows a confirmed purchase while both the player read and the position scan are pending", async () => {
  const { session, store, owner, show } = await setup();
  const initial = await store.tradeState(owner);
  const pending = Promise.withResolvers<typeof initial>();
  vi.spyOn(session, "positions").mockReturnValue(new Promise(() => {}));
  vi.spyOn(store, "tradeState").mockResolvedValueOnce(initial).mockReturnValue(pending.promise);
  await show();
  await click(/It will shake/);
  await advance(0);
  expect(screen.getByRole("button", { name: /you · Storm/ })).toBeTruthy();
  expect(screen.getByText("1,000.00 DEW")).toBeTruthy();
});

async function setupSale() {
  const { actions, session, store, owner, show } = await setup();
  await actions.buy(owner, "storm", 10n * SHARE, 0n);
  await actions.buy(owner, "calm", 10n * SHARE, 0n);
  const initial = await store.tradeState(owner);
  vi.spyOn(session, "positions").mockReturnValue(new Promise(() => {}));
  await show();
  expect(screen.getByRole("button", { name: /you · Storm/ })).toBeTruthy();

  const pending = vi.fn(() => new Promise<typeof initial>(() => {}));
  vi.spyOn(store, "tradeState").mockResolvedValueOnce(initial).mockImplementation(pending);
  return { ...initial, pending };
}

it("shows the shares left after a confirmed partial sale while the player read is pending", async () => {
  // The Sell button always submits the whole side. Use its account for a partial order.
  const ticket = vi.spyOn(trading, "Trade");
  const { market, player, pending } = await setupSale();
  const account = ticket.mock.lastCall?.[0].account;
  const amount = 5n * SHARE;
  const quote = quoteSell(market, player, market.lastAt, "storm", amount);
  if (!account || !quote.ok) throw Error();
  await act(async () => {
    void account.trade({ kind: "sell", side: "storm", amount }, market.seasonId, quote.out);
  });
  await advance(0);
  expect(pending).toHaveBeenCalledOnce();
  await click(/you · Storm/);
  expect(screen.getByRole("complementary").textContent).toContain(
    `${format(player.storm - amount)}\u00a0shares`,
  );
});

it("removes only the sold plant after a confirmed full sale while the player read is pending", async () => {
  const { pending } = await setupSale();
  await click(/Sell · .* Storm shares/);
  await advance(0);
  expect(pending).toHaveBeenCalledOnce();
  expect(screen.queryByRole("button", { name: /you · Storm/ })).toBeNull();
  expect(screen.getByRole("button", { name: /you · Calm/ })).toBeTruthy();
});

it("FINAL-04 identifies a confirmed buy in a different season even with a delayed feed", async () => {
  const { actions, show } = await setup();
  vi.spyOn(actions, "buy").mockResolvedValue({
    signature: "late",
    seasonId: 2n,
    out: 19504892n,
    fee: 200000n,
  });
  await show();
  await click(/It will shake/);
  expect(screen.getByRole("alert").textContent).toContain("Buy confirmed in season 2");
  expect(document.querySelector(".plant.own")).toBeNull();
});

it("FINAL-05 shows the paid transfer and retries only the return after sponsor depletion", async () => {
  const { actions, show } = await setup();
  vi.spyOn(actions, "rejoin").mockRejectedValueOnce(
    new GameError("sponsor", "The sponsor is out of SOL. Try again later."),
  );
  const pay = vi.spyOn(actions, "withdraw");
  await show();
  await requestCash();
  expect(screen.getByText(/123.45 DEW sent/)).toBeTruthy();
  expect(screen.getByText(/Return pending/)).toBeTruthy();
  await click("Retry return");
  expect(pay).toHaveBeenCalledOnce();
  expect(screen.getByText("876.55 DEW")).toBeTruthy();
});

const stormPosition = (owner: string) => ({
  ...emptyPlayer(owner),
  seasonId: 1n,
  storm: 441787148n,
  invested: 250n * SHARE,
  balance: 750n * SHARE,
});

it("FINAL-06 drops pre-close plants on reconnect to settlement after a last-second sale", async () => {
  const { session, owner, store, show } = await setup();
  const live = sample(890);
  const publish = stream(session, live);
  const open = stormPosition(owner);
  const sold = { ...open, storm: 0n, proceeds: 240099999n, balance: 990099999n };
  vi.spyOn(store, "locate").mockResolvedValue({ where: "rollup", player: open });
  const scans = vi
    .spyOn(session, "positions")
    .mockResolvedValueOnce([open, stormPosition("neighbor")])
    .mockResolvedValue([]);
  const { market } = await fakeSession("result").feed.snapshot();
  const settled = { ...market, results: [{ ...market.results[0], stormPpm: 800000n }] };
  const read = Promise.withResolvers<{ market: MarketView; player: typeof open }>();
  vi.spyOn(store, "tradeState").mockReturnValue(read.promise);
  await show();
  await advance(300);
  expect(document.querySelectorAll(".plant")).toHaveLength(2);
  await publish(live, false);
  await publish(settled);
  await advance(500);
  expect(document.querySelectorAll(".plant")).toHaveLength(0);
  expect(screen.queryByText(/Your payout/)).toBeNull();
  read.resolve({ market: settled, player: sold });
  await advance(2200);
  expect(screen.getByText("Your season · −9.90 DEW")).toBeTruthy();
  expect(document.querySelectorAll(".plant")).toHaveLength(0);
  expect(scans.mock.calls.length).toBeGreaterThan(1);
});

it("FINAL-07 keeps the old line on the result and estimates the next line on ticket and guide", async () => {
  const { session, show } = await setup();
  const { market } = await fakeSession("result").feed.snapshot();
  const idle = {
    ...market,
    seasonId: 495n,
    results: [{ ...market.results[0], seasonId: 495n, strike: 2401027093n }],
    meter: { ...market.meter, rate: 1724377935n },
  };
  stream(session, idle);
  await show();
  expect(document.querySelector(".result")?.textContent).toContain("line was 5.4");
  expect(document.querySelector(".linePrice")?.textContent).toMatch(/Est.*next line.*4.5 bp/i);
  expect(document.querySelector("#guide")?.textContent).toContain("4.5 bp");
  expect(document.querySelector("#guide")?.textContent).not.toContain("5.4 bp");
  expect(screen.getAllByText(/Opens season 496/)).toHaveLength(2);
});

it("FINAL-09 replaces pool P&L immediately when the same season settles", async () => {
  const { session, owner, store, show } = await setup();
  const m = sample(890);
  const publish = stream(session, { ...m, stormReserve: 803212852n, calmReserve: 1245000000n });
  const player = stormPosition(owner);
  const scan = vi.spyOn(store, "leaderboard").mockResolvedValue([player]);
  await show();
  await openRankings();
  expect(screen.getByText("+18.53")).toBeTruthy();
  const { market } = await fakeSession("result").feed.snapshot();
  const next = Promise.withResolvers<(typeof player)[]>();
  scan.mockReturnValueOnce(next.promise);
  await publish({ ...market, results: [{ ...market.results[0], stormPpm: 200000n }] });
  expect(screen.getByText(/Storm paid 0.20/)).toBeTruthy();
  expect(screen.queryByText("+18.53")).toBeNull();
  expect(scan).toHaveBeenCalledTimes(2);
  next.resolve([player]);
  await advance(0);
  expect(screen.getByText("−161.64")).toBeTruthy();
  expect(screen.getByText(/Settled P&L/)).toBeTruthy();
});

it("FINAL-15 keeps replacement owners unclassified until recovery and refreshes open rankings", async () => {
  const { session, store, show } = await setup();
  session.botsReady = false;
  session.bots = [];
  const bot = stormPosition("9kQ29replacement");
  vi.spyOn(session, "positions").mockResolvedValue([bot]);
  const scan = vi.spyOn(store, "leaderboard").mockResolvedValue([bot]);
  await show();
  await advance(300);
  await openRankings();
  expect(document.querySelector(".plant b")?.textContent).toBe("Checking…");
  expect(screen.getByText("Checking…", { selector: "td" })).toBeTruthy();
  session.bots.push({ owner: bot.owner, name: "Contrarian" });
  session.botsReady = true;
  await advance(300);
  expect(screen.getByText("Contrarian · bot", { selector: "td" })).toBeTruthy();
  expect(document.querySelector(".plant b")?.textContent).toBe("Contrarian · bot");
  expect(scan).toHaveBeenCalledTimes(2);
});

it("FINAL-15 marks unknown owners pending on a lost roster stream until the next complete update", async () => {
  const config = await createConfig({ admin: SYSTEM_PROGRAM });
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({ ...config, bots: [], botsReady: false }),
  );
  const events = new EventTarget();
  vi.stubGlobal(
    "EventSource",
    class {
      addEventListener = events.addEventListener.bind(events);
      close() {}
    },
  );
  try {
    const live = await composition.connect();
    expect(live.botsReady).toBe(false);
    events.dispatchEvent(
      new MessageEvent("bots", {
        data: JSON.stringify([{ owner: "replacement", name: "Breeze" }]),
      }),
    );
    expect(live.bots).toContainEqual({ owner: "replacement", name: "Breeze" });
    events.dispatchEvent(new MessageEvent("botsReady", { data: "true" }));
    expect(live.botsReady).toBe(true);
    events.dispatchEvent(new Event("error"));
    expect(live.botsReady).toBe(false);
    live.close();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("FINAL-05 stops automatic return retries on a persistent outage after payment", async () => {
  const { actions, show } = await setup();
  vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({ error: "network" }, { status: 503 }),
  );
  const offline = async () => {
    await post("rejoin", { transaction: "packet" });
  };
  const rejoin = vi
    .spyOn(actions, "rejoin")
    .mockImplementationOnce(offline)
    .mockImplementationOnce(offline);
  const withdraw = vi.spyOn(actions, "withdraw");
  await show();
  await requestCash();
  await advance(5000);
  expect(screen.getByText(/Return pending/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Retry return" })).toBeTruthy();
  await advance(5000);
  expect(rejoin).toHaveBeenCalledTimes(2);
  await click("Retry return");
  expect(withdraw).toHaveBeenCalledOnce();
  expect(screen.getByText("876.55 DEW")).toBeTruthy();
});
