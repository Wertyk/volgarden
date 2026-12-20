# VolGarden simulator

[`docs/MARKET.md`](../../docs/MARKET.md) lists the settings chosen with this simulator.
The recording used to choose them (about 200 MB) is not part of the repository. Any directory of CSV files
in the format below works. [`tools/sim/tests/data`](tests/data) is a small synthetic example.

## Run

Run from `volgarden/`. Use `--help` for all options and defaults.

```sh
cargo build --locked --release -p volgarden-sim
target/release/volgarden-sim tools/sim/tests/data
target/release/volgarden-sim --help
```

Set `RECORDINGS` to your CSV directory for a full sweep or a single configuration.

```sh
target/release/volgarden-sim "$RECORDINGS" --sweep --rng-seed 42 --seed-dew 5000 \
  --json sweep.json > sweep.md
target/release/volgarden-sim "$RECORDINGS" --rate-window 600 --strike-mul-ppm 1000000 \
  --fee-ppm 10000 --seed-dew 500 --trend --json -
```

`--sweep` runs all 84 window, multiplier and fee combinations on all available Rayon threads.
Amounts are in DEW with up to six decimal places. To compare pool deposit caps (`--seed-dew`),
keep the random seed (`--rng-seed`) fixed.

By default, stdout contains a Markdown table and a JSON block. `--json FILE` sends JSON to a file
(`.csv` paths are rejected) and keeps the table on stdout. `--json -` prints only JSON.

## Replay

Use headerless `*.csv` files with these columns.

```text
receive_ms,feed,slot,raw_price,publish_time_s
```

Both times use the same epoch. The simulator validates `slot` but runs on receipt time.
It merges updates by receipt time per feed. Ties go to the last row by filename, then row number.

- **Ticks.** Every 100 ms the crank reads the latest update received by then. A price must be positive
  and −2 to 5 whole seconds old, inclusive, measured from publication. Stale ticks advance the clock
  without adding coverage.
- **Gaps.** The crank keeps reading the last update for gaps up to and including `--max-gap-seconds`
  (default 60). Longer gaps reset the market, warm-up and balances. `unfinished_seasons` counts open
  seasons discarded at these breaks or at the end of the merged feed.
- **Opening.** A fresh tick completing the 300-second warm-up on a second boundary allows immediate
  opening. After each season and a random 5–60 second pause, the simulator tries to open at the next
  whole second with a fresh price, before recording that tick. It rechecks the last accepted price
  against its publication time. The last accepted tick must be from this second or the previous one.
- **Opener.** To keep scenarios comparable, a separate wallet buys a random side at each opening
  (`--opening-dew`, default 0.01). Its fee and payout affect the pool return.

`--treasury-dew` and `--wallet-dew` set starting balances per segment for the treasury and each wallet.
Strategy wallets represent groups of players. Balances carry over between seasons. If the opener or
treasury runs short, the segment ends and counts toward `exhausted_segments`.

To test exhaustion, the simulator accepts a running market's remaining balance. A new on-chain market
requires at least 100,000 DEW. Each season draws 10% of the treasury, capped at `--seed-dew`. Below
1,000 DEW the treasury cannot supply the 100 DEW minimum. There is no refill instruction, so play can
resume only in a new market.

## Traders

All five scenarios and the optional sixth share a random schedule of bells and pauses. Orders use a
separate random stream. Traders act after the last tick of each trading second (0–89), noise first.

- `noise` acts with probability 1/4 and picks either side with equal probability. If it holds shares
  there, it tries to sell them all with probability 1/4. Otherwise it buys a random amount between
  `--noise-min-dew` and `--noise-max-dew` inclusive. It skips unaffordable buys and sales below the minimum.
- `informed` trades alone or alongside noise in `noise+informed`. The two variants limit it to seconds
  80–89 (`informed-last-10s`) or second 0 (`informed-first-second`).
- `--trend` adds `noise+trend`. The follower compares the same 0.01 DEW Storm quote before and after
  a noise trade. If the quote changes and funds allow, it spends `--trend-dew` on the side that rose
  in price (Storm for fewer shares, Calm for more).

### Informed orders

The trader projects volatility to the midpoint of the possible bell times. It weights the background
`rate` by 60 seconds and the observed season rate by elapsed seconds. `payout_ppm` converts the forecast
to expected payouts per share.

The trader tests a 0.01 DEW buy with `quote_buy`, trying Storm first and Calm only if Storm fails.
It subtracts `--margin-ppm` from the forecast per share. The adjusted payout must beat the cost with fees.

It sizes the order for expected profit without the margin, in 0.01 DEW steps up to the smaller of its
balance and `--informed-max-dew`. For large orders, an approximate ternary search narrows the range
before a full scan of the remainder. It also checks the last full step and the exact cap. It buys only
for positive expected profit. If it switches sides, it holds both until settlement.

## Results

Each row covers all completed seasons for one feed, configuration and scenario, including VOID.
With no completed seasons, statistics are absent.

- Storm wins only above 500,000 parts per million (ppm). VOID pays 500,000 ppm. `payout_ppm` reports
  nearest-rank P10, P25, P50, P75 and P90 for sampled Storm payouts.
- For each non-VOID season, the simulator calls `ring` on copies of the same pre-settlement state for
  all 30 possible bells. The range is the highest Storm payout minus the lowest, zero for VOID.
  The table shows the mean and maximum range in ppm.
- Pool return is the treasury change from just before the opening buy to settlement, including fees
  but excluding rounding remainders from `harvest`. `pool_worst_sampled_pct` is the lowest return across
  sampled outcomes. Informed profit is the final payout minus all purchases. Both percentages use the
  season's actual pool deposit.
- In JSON, `pool_by_season_pct` lists each season's minimum, mean and maximum pool returns across
  all 30 bells. All three are equal for VOID. `pool_all_bells_min_pct`, `pool_all_bells_mean_pct` and
  `pool_all_bells_max_pct` weight every season and bell combination equally.
- `changes_mean` averages feed price changes per season, excluding changes between seasons.

### 95% intervals

The simulator estimates intervals for the Storm win rate and mean pool return. It divides each segment
into non-overlapping blocks of consecutive seasons (`--block`, default 10), keeping short final blocks.
Each bootstrap sample draws the original number of blocks with replacement and weights rates and means
by season count. The bounds are the 2.5th and 97.5th percentiles across samples (`--resamples`, default
1,000). One block gives no interval.

Intervals reflect only resampling of the input recording and depend on block length. Replay assumes an
exact crank, instant randomness, no order queue and immediate payout collection. It omits network delays,
VRF retries, transaction failures, real wallet behavior and traders' influence on the external feed.
