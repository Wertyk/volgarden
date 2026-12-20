import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import { recorded } from "./composition";
import { drawingSecond } from "./drawing";
import { fakeSession, sample } from "./fake";
import {
  botEvents,
  capture,
  decode,
  encode,
  frames,
  type Recording,
  recordSeason,
  replay,
} from "./recording";

it("keeps every draw tick through the callback and plays the same bell under 400 KB gzip", async () => {
  const session = fakeSession("live");
  session.feedAddress = "alternate";
  const positions = await session.positions();
  const end = sample(1200);
  const result = await fakeSession("result").feed.snapshot();
  // Joining late or missing the entire draw must not publish a partial season.
  const partial = recordSeason(session, undefined, vi.fn());
  partial({ market: sample(0), slot: 2n }, 61000);
  expect(partial(result, 182000)).toBeUndefined();
  const record = recordSeason(session);

  const start = 183000;
  for (let i = 0; i <= 1200; i++) {
    record(
      { market: sample(i), slot: BigInt(i * 10) },
      start + 100 * i,
      i % 11 ? undefined : positions,
    );
  }
  const seconds = [];
  for (let i = 1n; i <= 22n; i++) {
    const market = {
      ...end,
      phase: "drawing" as const,
      bellRequestedAt: end.lastAt,
      bellAttempt: 1n,
      meter: { ...end.meter, samples: end.meter.samples + i },
    };
    seconds.push(drawingSecond(market, false));
    expect(
      record({ market, slot: 12000n + i * 10n }, start + 120000 + Number(i) * 100),
    ).toBeUndefined();
  }
  const log = record({ ...result, slot: 12230n }, start + 122300);
  if (!log) throw Error("Missing season");
  const raw = encode(log);
  expect(gzipSync(raw).length).toBeLessThan(400000);
  const stored = decode(raw);
  const draw = Array.from(frames(stored)).filter(
    ({ snapshot }) => snapshot.market.phase === "drawing",
  );
  expect(draw.map(({ snapshot }) => drawingSecond(snapshot.market, false))).toEqual(seconds);
  expect(draw[0].snapshot.market.bellRequestedAt).toBe(end.lastAt);
  expect(draw.at(-1)?.ms).toBe(122200);
  expect(stored.entries.at(-1)?.ms).toBe(122300);
  const playback = replay(stored);
  expect(playback.feedAddress).toBe("alternate");
  vi.useFakeTimers();
  const stop = playback.feed.subscribe(
    () => {},
    () => {},
  );
  try {
    vi.advanceTimersByTime(120100);
    expect((await playback.feed.snapshot()).market.phase).toBe("drawing");
    vi.advanceTimersByTime(2200);
    expect((await playback.feed.snapshot()).market.results[0].bell).toBe(106);
  } finally {
    stop();
    vi.useRealTimers();
  }
});

const raw = readFileSync(new URL("../public/season.json", import.meta.url), "utf8");

it("waits for a zero-sample opening and rejects gaps over two seconds", () => {
  const all = Array.from(frames(decode(raw)));
  const opening = all[0];
  const draw = all.find((f) => f.snapshot.market.phase === "drawing");
  const end = all.at(-1);
  if (!draw || !end) throw Error("Missing draw");
  const warn = vi.fn();
  const record = recordSeason(fakeSession("live"), undefined, warn);
  const attempt = (id: bigint, selected: typeof all) => {
    let log: Recording | undefined;
    for (const {
      snapshot: { market, slot },
      ms,
    } of selected) {
      const results = market.results.map((r) => ({ ...r, seasonId: id }));
      log = record({ market: { ...market, seasonId: id, results }, slot }, ms);
    }
    return log;
  };
  // One sample can already have been taken in the opening second.
  const late = { ...opening.snapshot.market, seasonSamples: 1n };
  expect(
    attempt(1n, [{ ...opening, snapshot: { ...opening.snapshot, market: late } }, ...all.slice(1)]),
  ).toBeUndefined();
  expect(warn).toHaveBeenLastCalledWith(expect.stringMatching(/zero samples/i));
  expect(attempt(2n, [opening, draw])).toBeUndefined();
  expect(warn).toHaveBeenLastCalledWith(expect.stringMatching(/gap/i));
  expect(attempt(2n, [end])).toBeUndefined();
  expect(warn).toHaveBeenLastCalledWith(expect.stringMatching(/gap/i));
  // A batched reconnect can also deliver minutes of chain time at once.
  expect(attempt(3n, [opening, { ...draw, ms: 100 }, { ...end, ms: 200 }])).toBeUndefined();
  const delayed = (gap: number) =>
    all.map((f, i) => (i ? { ...f, ms: f.ms + gap - all[1].ms } : f));
  expect(attempt(4n, delayed(2001))).toBeUndefined();
  expect(attempt(5n, delayed(2000))?.entries).toHaveLength(all.length);
});

it("keeps a better existing recording", () => {
  const current = decode(raw);
  const warn = vi.fn();
  const record = recordSeason(current, current, warn);
  let candidate: Recording | undefined;
  let dropped = false;
  for (const { ms, snapshot } of frames(current)) {
    if (!dropped && snapshot.market.seasonSamples > 0) {
      dropped = true;
      continue;
    }
    candidate = record(snapshot, ms);
  }
  expect(candidate).toBeUndefined();
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/existing/i));
});

it("keeps every bot generation across split live events", () => {
  const first = { owner: "a", name: "Aster" };
  const second = { owner: "b", name: "Aster" };
  const third = { owner: "c", name: "Sorrel" };
  const label = { market: "m", program: "p", bots: [first] };
  const record = recordSeason(label);
  const push = botEvents(label);
  const event = (bots: typeof label.bots) => `event: bots\ndata: ${JSON.stringify(bots)}\n\n`;
  let done: Recording | undefined;
  for (const { ms, snapshot } of frames(decode(raw))) {
    done = record(snapshot, ms);
    if (!ms) {
      const changes = `${event([first, second])}event: visitors\ndata: 1\n\n${event([third])}`;
      push(changes.slice(0, 21));
      push(changes.slice(21));
      botEvents(label)(event([third]));
    }
  }
  expect(done?.bots).toEqual([first, second, third]);
});

it("allows a 1 Mbit/s recording download even without compression", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout");
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(raw));
  try {
    await recorded();
    expect(timeout.mock.calls[0][0]).toBeGreaterThan((Buffer.byteLength(raw) * 8) / 1000);
  } finally {
    vi.restoreAllMocks();
  }
});

it("FINAL-06 never promotes the last trading scan to settlement on replay", async () => {
  const session = fakeSession("live");
  const recording = capture(session);
  recording.append({ market: sample(890), slot: 1n }, 0, await session.positions());
  recording.append(await fakeSession("result").feed.snapshot(), 34000);
  expect([...frames(recording.data)].at(-1)?.positions).toEqual([]);
});

it("FINAL-15 carries incomplete classification into a recording until the roster arrives", () => {
  const label = { market: "m", program: "p", bots: [], botsReady: false };
  const push = botEvents(label);
  const log = capture(label);
  log.append({ market: sample(0), slot: 1n }, 0);
  expect(replay(log.data).botsReady).toBe(false);
  push(
    'event: bots\ndata: [{"name":"Contrarian","owner":"b"}]\n\nevent: botsReady\ndata: true\n\n',
  );
  expect(label.botsReady).toBe(true);
  expect(label.bots).toEqual([{ name: "Contrarian", owner: "b" }]);
});
