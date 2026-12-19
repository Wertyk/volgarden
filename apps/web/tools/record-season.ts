import { mkdir, writeFile } from "node:fs/promises";
import type { PlayerView } from "@volgarden/domain";
import { connect } from "../src/composition";
import { capture, encode } from "../src/recording";

const origin = new URL(process.argv[2] ?? "http://localhost:8080").origin;
const session = await connect(origin);
// Node has no native EventSource. Drain the SSE response to count as a visitor.
const controller = new AbortController();
const keepAwake = async () => {
  while (!controller.signal.aborted) {
    try {
      const response = await fetch(`${origin}/api/live`, { signal: controller.signal });
      if (response.body) await response.body.pipeTo(new WritableStream());
    } catch {
      if (controller.signal.aborted) return;
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
};
void keepAwake();
const log = capture(session);
let season: bigint | undefined;
let start = 0;
let players: PlayerView[] | undefined;
let polling = false;
const refresh = async () => {
  if (polling) return;
  polling = true;
  try {
    players = await session.positions();
  } catch {
    console.warn("Position scan missed");
  } finally {
    polling = false;
  }
};
console.log("Watching SOL/USD. Waiting for the next full season.");
const timer = setInterval(refresh, 1100);
let stop: () => void = () => {};
try {
  await new Promise<void>((resolve, reject) => {
    const deadline = setTimeout(() => reject(Error("No complete season in 12 minutes")), 720000);
    stop = session.feed.subscribe(
      (snapshot) => {
        const m = snapshot.market;
        if (!season) {
          if (m.phase !== "live" || m.lastAt !== m.openedAt) return;
          season = m.seasonId;
          start = Date.now();
          console.log("Recording season", String(season));
        }
        if (season !== m.seasonId) {
          clearTimeout(deadline);
          reject(Error("Missed the bell"));
          return;
        }
        // Results for earlier seasons are not part of this recording.
        const results = m.results.filter((result) => result.seasonId === season);
        log.append({ ...snapshot, market: { ...m, results } }, Date.now() - start, players);
        players = undefined;
        if (m.results.some((r) => r.seasonId === season)) {
          clearTimeout(deadline);
          resolve();
        }
      },
      (state) => console.log(state),
    );
  });
  const output = new URL("../public/season.json", import.meta.url);
  await mkdir(new URL(".", output), { recursive: true });
  await writeFile(output, encode(log.data));
  console.log("Saved", log.data.entries.length, "observations to public/season.json");
} finally {
  controller.abort();
  stop();
  session.close();
  clearInterval(timer);
}
