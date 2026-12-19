# VolGarden web

Run these commands from the repository root.

| Command                                 | Purpose                                                                  |
| --------------------------------------- | ------------------------------------------------------------------------ |
| `pnpm --filter @volgarden/web dev`      | Start Vite. It proxies `/api` and `/healthz` to `http://127.0.0.1:8080`. |
| `pnpm --filter @volgarden/web check`    | Run Biome, TypeScript, unit tests and the production build.              |
| `pnpm --filter @volgarden/web build`    | Write the production site to `apps/web/dist`.                            |
| `pnpm --filter @volgarden/web test:e2e` | Run Playwright in Chromium at desktop and phone sizes.                   |

## Practice scenarios

In development, open `/?fake=live` to trade without a server or devnet. Replace `live` with any of these values.

| `?fake=` value                                  | What to expect                                                                                          |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `live`, `storm`, `still`                        | Normal, high or low volatility with the same line.                                                      |
| `warm`, `idle`, `locked`, `drawing`             | Warm-up, waiting for the first buy, trading closed or the bell draw.                                    |
| `result`, `void`                                | A settled season or a void due to missing prices.                                                       |
| `bell`                                          | Two seconds left in season 4 with Storm shares. The bell picks second 106.                              |
| `connecting`, `lost`, `recorded`, `unavailable` | Connecting, frozen feed, read-only replay screen or no recording.                                       |
| `refused`, `sponsor`, `limit`                   | A price change on the first trade, depleted sponsor funds or a join limit.                              |
| `cash`                                          | Slow withdrawal steps. The practice account and withdrawal journal survive reloads in `sessionStorage`. |

## Record a season

Point the recorder at a running devnet server. Record before building so Vite includes the replay.

```sh
pnpm --filter @volgarden/web record http://localhost:8080
pnpm --filter @volgarden/web build
```

The recorder reads public data and waits up to 12 minutes for a season from opening through the draw and settlement. It skips voids and missed draws. It replaces `apps/web/public/season.json` only if the recording is under 400,000 bytes gzipped.

If the live feed fails before the first snapshot, the site loops the recording with trading disabled. If the feed drops later, the site keeps the last live reading and shows its age.

## File format

`season.json` contains `version` (1), `program`, `market`, `bots` and an ordered `entries` array. Each entry stores elapsed milliseconds (`ms`), `slot`, market state (`market`) and checkpoint changes (`patches`) as `[index, checkpoint]` pairs. The first entry sets all 120 checkpoints. When present, `positions` replaces the previous list of open positions. BigInt values use decimal strings wrapped as `{"integer":"123"}`.
