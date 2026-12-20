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
| `first`, `main`                                 | A storm before Play, or season 34 with a 50 DEW Storm purchase already made.                            |
| `crowd`                                         | Thirty positions. Buy both sides to check that your two plants stay visible.                            |
| `paused`                                        | Stale prices while the connection and season clock still advance.                                       |
| `live`, `storm`, `still`                        | Normal, high or low volatility with the same line.                                                      |
| `warm`, `idle`, `locked`, `drawing`             | Warm-up, waiting for the first buy, trading closed or the bell draw.                                    |
| `result`, `void`                                | A settled season or a void due to missing prices.                                                       |
| `bell`                                          | Two seconds left in season 4 with Storm shares. The bell picks second 106.                              |
| `storm-win`, `calm-win`, `both-win`, `loss`     | Watch settlement after about five seconds. The practice player then collects the payout automatically.  |
| `connecting`, `lost`, `recorded`, `unavailable` | Connecting, frozen feed, read-only replay screen or no recording.                                       |
| `refused`, `sponsor`, `limit`                   | A price change on the first trade, depleted sponsor funds or a join limit.                              |
| `cash`                                          | Slow withdrawal steps. The practice account and withdrawal journal survive reloads in `sessionStorage`. |

## Reading the garden

Press Play to join. Pick a stake, then buy Calm on the left or Storm on the right. The ruler centers the 0.50 line between the buttons. Halving or doubling volatility moves a mark by 33% of the ruler’s width, up to the edge margins. The orange dot shows measured volatility and the blue diamond shows the market expectation. Only the dot remains after settlement. A void clears both marks.

Select a plant to inspect shares, value and owner. Cacti represent Calm and flowers represent Storm. Before Play the garden shows up to four of the largest positions. After Play your positions take priority, followed by the largest remaining share counts, up to four plants below 700 px and eight elsewhere. Fewer plants appear when labels need extra room.

To see five blooms grow on desktop, open `/?fake=storm`, press Play, select Max and buy Storm. Try two 50 DEW orders to see the second purchase add to the first, then sell. New shares grow over 900 ms. Sales and layout changes take 400 ms. The first scan after a gap, reconnect or tab return establishes a new baseline.

The scene uses one visible canvas. Clouds and terrain are cached at twelve strength intervals. Each plant has its own cached drawing that sways with the weather. The trace keeps observed ticks and restores missing seconds from checkpoints, including at the end of the season. Dotted gaps mark missing coverage when it can be located unambiguously.

During a live draw, the sweep follows the meter. If the page saw the season live and receives the result within 15 seconds of the end by chain time, the screen flashes once for 280 ms and a bolt stays for three seconds. A short disconnect preserves that window. A replay, a previously settled season or reduced motion shows only the final mark. Hidden tabs stop the frame loop.

After a witnessed bell, a positive season result sheds petals from your Storm flowers and opens flowers on your Calm cactus, according to the sides you still hold. Reduced motion shows the final state immediately. After settlement the garden shows the positions that were confirmed at settlement until the next season starts. Your balance and result continue to reflect collections. Between seasons the ticket estimates the next line, which moves until the first buy.

Use `#guide`, `#leaderboard` or `#cash` to open a drawer tab. The balance opens Withdraw. Arrow keys move between tabs and Escape returns focus. Reloading during a withdrawal reopens its saved step. The read-only replay has no withdrawal controls.

The leaderboard uses pool prices during a season and final payouts after it. While the server restores its list of bots, unknown owners are labelled Checking.

Open `/proof` for the bundled checks. Select a season to copy its command and inspect its trust assumptions, RPC and addresses. The ledger displays ten checks at a time, including failed checks.

## Visual checks

The Playwright projects capture every practice scenario at 1440 × 785 and 390 × 844. They also check the crowded garden at 360 × 740, 768 × 1024, 1024 × 768 and 1920 × 1080. Use `pnpm --filter @volgarden/web test:e2e --reporter=html` to keep the screenshot and layout attachments in the report. The timing test records the duration of painting callbacks after warm-up at normal speed and 4× CPU slowdown. Its 95th percentile budgets are 4 ms and 8 ms respectively.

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
