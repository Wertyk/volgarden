import { gzipSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import { drawingSecond } from "./drawing";
import { fakeSession, sample } from "./fake";
import { decode, encode, frames, recordSeason, replay } from "./recording";

it("keeps every draw tick through the callback and plays the same bell under 400 KB gzip", async () => {
  const session = fakeSession("live");
  const positions = await session.positions();
  const record = recordSeason(session);
  const end = sample(1200);
  const result = await fakeSession("result").feed.snapshot();
  // Joining late or missing the entire draw must not publish a partial season.
  record({ market: sample(600), slot: 1n }, 0);
  expect(record(result, 60000)).toBeUndefined();
  record({ market: sample(0), slot: 2n }, 61000);
  expect(record(result, 182000)).toBeUndefined();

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
