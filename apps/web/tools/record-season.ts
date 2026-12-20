import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import type { PlayerView } from "@volgarden/domain";
import { connect } from "../src/composition";
import { botEvents, decode, encode, type Recording, recordSeason } from "../src/recording";

const output = new URL("../public/season.json", import.meta.url);
const existing = await readFile(output, "utf8").then(decode, (error) => {
  if (error.code !== "ENOENT") throw error;
  return undefined;
});
const origin = new URL(process.argv[2] ?? "http://localhost:8080").origin;
const session = await connect(origin);
// Node has no native EventSource. Reconnect for the current bot roster.
const controller = new AbortController();
const keepAwake = async () => {
  while (!controller.signal.aborted) {
    try {
      const response = await fetch(`${origin}/api/live`, { signal: controller.signal });
      if (response.body)
        await response.body
          .pipeThrough(new TextDecoderStream())
          .pipeTo(new WritableStream({ write: botEvents(session) }));
    } catch {
      if (controller.signal.aborted) return;
    }
    session.botsReady = false;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
};
void keepAwake();
const record = recordSeason(session, existing);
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
console.log("Waiting for the next full season.");
const timer = setInterval(refresh, 1100);
let stop: () => void = () => {};
try {
  const log = await new Promise<Recording>((resolve, reject) => {
    const deadline = setTimeout(() => reject(Error("No complete season in 12 minutes")), 720000);
    stop = session.feed.subscribe(
      (snapshot) => {
        const log = record(snapshot, Math.round(performance.now()), players);
        players = undefined;
        if (log) {
          clearTimeout(deadline);
          resolve(log);
        }
      },
      (state) => console.log(state),
    );
  });
  const raw = encode(log);
  const bytes = gzipSync(raw).length;
  const last = log.entries.at(-1);
  const draw = log.entries.find((frame) => frame.market.phase === "drawing");
  if (!last || !draw) throw Error("Missing bell draw");
  console.log(
    `Season ${last.market.seasonId}: ${last.ms} ms, draw ${last.ms - draw.ms} ms, bell ${last.market.results[0].bell}s, ${bytes} bytes gzip`,
  );
  if (bytes >= 400000) throw Error("Recording exceeds the 400 KB gzip budget");
  const temporary = new URL(`season-${process.pid}.tmp`, output);
  await mkdir(new URL(".", output), { recursive: true });
  await writeFile(temporary, raw);
  await rename(temporary, output);
  console.log("Saved", log.entries.length, "observations to public/season.json");
} finally {
  controller.abort();
  stop();
  session.close();
  clearInterval(timer);
}
