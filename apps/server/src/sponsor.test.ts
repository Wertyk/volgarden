import { DatabaseSync } from "node:sqlite";
import type { BeforeSend, TxStatus } from "@volgarden/application";
import { expect, it, vi } from "vitest";
import { reason } from "./log";
import { type ReserveRelay, Sponsor } from "./sponsor";

const hour = 3600000;
function fake() {
  let time = 0;
  const db = new DatabaseSync(":memory:");
  const players = new Set<string>();
  const chain = {
    exists: vi.fn(async (owner: string) => players.has(owner)),
    balance: vi.fn(async () => 500_000_000n),
    status: vi.fn(async (): Promise<TxStatus> => "pending"),
    join: vi.fn(async (owner: string, save: BeforeSend) => {
      await save({ signature: owner, lastValidBlockHeight: 900n });
      players.add(owner);
      return owner;
    }),
  };
  const restart = () =>
    new Sponsor(db, chain, { ip: 1, hour: 2, day: 3, concurrency: 2, floor: 50n }, () => time);
  return {
    restart,
    s: restart(),
    chain,
    advance: (ms: number) => {
      time += ms;
    },
  };
}
it("bounds distinct requests concurrently and shares the first receipt per owner", async () => {
  const { s, chain, restart } = fake();
  const a = s.join("a", "one");
  const b = s.join("a", "two");
  const c = s.join("b", "two");
  await expect(s.join("c", "three")).rejects.toMatchObject({ retryAfterSeconds: 1 });
  expect(await Promise.all([a, b, c])).toEqual(["a", "a", "b"]);
  expect(await s.join("a", "one")).toBeNull();
  expect(await restart().join("b", "two")).toBeNull();
  expect(chain.join).toHaveBeenCalledTimes(2);
});
it("enforces rolling IP, hour and day windows even across restarts", async () => {
  const { s, advance, restart } = fake();
  await s.join("another", "one");
  advance(2000);
  await expect(s.join("b", "one")).rejects.toMatchObject({ retryAfterSeconds: 3598 });
  await s.join("b", "two");
  await expect(restart().join("c", "three")).rejects.toMatchObject({ retryAfterSeconds: 3598 });
  advance(hour - 2000);
  await restart().join("c", "one");
  advance(hour);
  await expect(s.join("d", "two")).rejects.toMatchObject({ retryAfterSeconds: 22 * 3600 });
  advance(22 * hour);
  expect(await s.join("d", "two")).toBe("d");
});
it("reserves separate rolling budgets for bots and visitors across restarts", async () => {
  const { s, advance, restart } = fake();
  const bots = async (group: number) => {
    for (let i = 0; i < 6; i++) await s.joinBot(`bot-${group}-${i}`);
  };
  await bots(0);
  await expect(restart().joinBot("extra")).rejects.toMatchObject({ retryAfterSeconds: 3600 });
  await s.join("a", "one");
  await s.join("b", "two");
  await expect(s.join("c", "three")).rejects.toThrow("limit");
  advance(hour);
  await restart().join("c", "three");
  await bots(1);
  advance(hour);
  await expect(restart().joinBot("extra")).rejects.toMatchObject({ retryAfterSeconds: 22 * 3600 });
  await expect(s.join("d", "four")).rejects.toThrow("limit");
  advance(22 * hour);
  expect(await s.joinBot("extra")).toBe("extra");
  expect(await s.join("d", "four")).toBe("d");
});
it("fails closed at low balance and after ambiguous RPC submission until expiry", async () => {
  const { s, chain, restart, advance } = fake();
  chain.balance.mockResolvedValueOnce(49n);
  expect(await s.join("a", "one").catch(reason)).toBe("LowSponsorBalance");
  chain.join.mockImplementationOnce(async (_, save) => {
    await save({ signature: "pending", lastValidBlockHeight: 900n });
    throw Error("offline");
  });
  await expect(s.join("a", "one")).rejects.toThrow();
  advance(hour);
  expect(await restart().join("a", "one").catch(reason)).toBe("JoinPending");
  chain.status.mockResolvedValueOnce("expired");
  expect(await restart().join("a", "one")).toBe("a");
  expect(chain.join).toHaveBeenCalledTimes(2);
});
it("counts relays independently and refuses a replay after restart before sending", async () => {
  const { s, restart } = fake();
  await s.relay("one", send("a"));
  await expect(restart().relay("two", send("a"))).rejects.toThrow("duplicate");
  await s.relay("one", send("b"));
  await s.join("another", "one");
});

it("keeps joins single-paid for 200 owners across RPC interruptions, duplicate clicks and cold restarts", async () => {
  const db = new DatabaseSync(":memory:");
  let seed = 127;
  const fail = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    if (seed % 5 === 0) throw Error("Lost RPC reply");
  };
  const payments = new Map<string, number>();
  const receipts = new Set<string>();
  let sequence = 0;
  const restart = () =>
    new Sponsor(
      db,
      {
        exists: async (owner) => {
          fail();
          return payments.has(owner);
        },
        balance: async () => 500_000_000n,
        status: async (tx) => {
          fail();
          return receipts.has(tx.signature) ? "confirmed" : "expired";
        },
        join: async (owner, save) => {
          const signature = String(++sequence);
          await save({ signature, lastValidBlockHeight: 99n });
          fail();
          payments.set(owner, (payments.get(owner) ?? 0) + 1);
          receipts.add(signature);
          fail();
          return signature;
        },
      },
      { ip: 500, hour: 500, day: 500, concurrency: 2, floor: 1n },
      () => 1,
    );
  for (let i = 0; i < 200; i++) {
    const owner = String(i);
    let confirmed = false;
    for (let retry = 0; retry < 30 && !confirmed; retry++) {
      const s = restart();
      const clicked = await Promise.allSettled([
        s.join(owner, "browser"),
        s.join(owner, "browser"),
      ]);
      confirmed = clicked.every((result) => result.status === "fulfilled");
    }
    expect(confirmed).toBe(true);
  }
  expect(payments.size).toBe(200);
  expect(new Set(payments.values())).toEqual(new Set([1]));
  db.close();
});

it("reconciles the latest receipt when attempts have the same timestamp", async () => {
  const db = new DatabaseSync(":memory:");
  let sequence = 0;
  const sponsor = new Sponsor(
    db,
    {
      exists: async () => false,
      status: async (tx) => (tx.signature === "1" ? "failed" : "pending"),
      balance: async () => 500_000_000n,
      join: async (_, save) => {
        const signature = String(++sequence);
        await save({ signature, lastValidBlockHeight: 99n });
        throw Error("offline");
      },
    },
    { ip: 4, hour: 4, day: 4, concurrency: 1, floor: 1n },
    () => 1,
  );
  await expect(sponsor.join("owner", "client")).rejects.toThrow("offline");
  await expect(sponsor.join("owner", "client")).rejects.toThrow("offline");
  await expect(sponsor.join("owner", "client")).rejects.toThrow("pending");
  expect(sequence).toBe(2);
  db.close();
});

const send =
  (sig: string, create = false) =>
  async (reserve: ReserveRelay) => {
    await reserve(sig, create, 900n);
    return sig;
  };
it("reserves lamports before concurrent joins and frees the hold after confirmation", async () => {
  const { s, chain } = fake();
  chain.balance.mockResolvedValue(12_000_050n);
  const release = Promise.withResolvers<void>();
  const reserved = Promise.withResolvers<void>();
  chain.join.mockImplementationOnce(async (owner, save) => {
    await save({ signature: owner, lastValidBlockHeight: 1n });
    reserved.resolve();
    await release.promise;
    return owner;
  });
  const first = s.join("alice", "one");
  await reserved.promise;
  await expect(s.join("bob", "two")).rejects.toThrow("sponsor");
  release.resolve();
  await first;
  expect(await s.join("bob", "two")).toBe("bob");
});
it("retains an ambiguous relay reservation across restart until expiry, with separate costs", async () => {
  const { s, chain, restart } = fake();
  chain.balance.mockResolvedValue(3_000_050n);
  await expect(
    s.relay(
      "one",
      async (reserve) => {
        await reserve("held", true, 900n);
        throw Error("offline");
      },
      "withdraw",
    ),
  ).rejects.toThrow("offline");
  expect(await restart().capacity("two")).toBe(false);
  await expect(s.relay("two", send("b"))).rejects.toThrow("sponsor");
  chain.status.mockResolvedValue("expired");
  chain.balance.mockResolvedValue(12_000_050n);
  expect(await restart().capacity("two")).toBe(true);
  chain.balance.mockResolvedValue(50_050n);
  await expect(s.relay("one", send("ata", true))).rejects.toThrow("sponsor");
  await expect(s.relay("one", send("again"), "rejoin")).rejects.toThrow("sponsor");
  await expect(s.relay("one", send("existing"))).resolves.toBe("existing");
});
it("maintains separate address, hourly and daily windows for withdrawals and returns", async () => {
  const { s, advance, restart } = fake();
  await s.join("alice", "one");
  await s.join("bob", "two");
  for (let i = 0; i < 20; i++) await s.relay("one", send(`w${i}`), "withdraw");
  expect(await restart().capacity("one")).toBe(false);
  expect(await s.capacity("two")).toBe(true);
  await expect(s.relay("one", send("denied"))).rejects.toThrow("limit");
  await s.relay("one", send("back"), "rejoin");
  for (let i = 20; i < 400; i++) {
    if (i % 120 === 0) {
      expect(await s.capacity("new")).toBe(false);
      advance(hour);
    }
    await s.relay(String(i), send(`w${i}`));
  }
  advance(hour);
  expect(await s.capacity("new")).toBe(false);
  advance(20 * hour);
  expect(await s.capacity("new")).toBe(true);
});

it("FINAL-05 budgets account creation and return together above the floor", async () => {
  const { chain } = fake();
  const s = new Sponsor(new DatabaseSync(":memory:"), chain, {
    ip: 1,
    hour: 2,
    day: 3,
    concurrency: 2,
    floor: 50_000_000n,
  });
  chain.balance.mockResolvedValue(55_000_000n);
  expect(await s.capacity("one")).toBe(false);
  chain.balance.mockResolvedValue(61_999_999n);
  expect(await s.capacity("one")).toBe(false);
  chain.balance.mockResolvedValue(62_000_000n);
  expect(await s.capacity("one")).toBe(true);
});

it("FINAL-05 declines exit when only the return quota is exhausted", async () => {
  const { s, restart } = fake();
  for (let i = 0; i < 20; i++) await s.relay("one", send(`back${i}`), "rejoin");
  expect(await restart().capacity("one")).toBe(false);
  expect(await s.capacity("two")).toBe(true);
});
