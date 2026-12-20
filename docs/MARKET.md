# How the market was set up

The program leaves four settings to the market. On devnet they are:

| Setting                                          | Value                   |
| ------------------------------------------------ | ----------------------- |
| Price feed                                       | SOL/USD, Pyth Lazer     |
| Memory of the usual volatility, `rate_window`    | 300 seconds             |
| Factor on the usual volatility, `strike_mul_ppm` | 820,000, that is × 0.82 |
| Fee on a buy or a sale, `fee_ppm`                | 20,000, that is 2%      |
| Pool deposit per season, `seed_max`              | 1,000 DEW               |

They apply from season 482. Seasons 28 to 481 ran with a memory of 600 seconds and a factor of 0.85. Every report in [`evidence/`](../evidence) contains the settings of its season.

## What we wanted

1. **A fair question.** Storm should win 45 to 55% of the seasons.
2. **A pool that survives.** Against a mix of random traders and one well-informed trader, the pool should lose no more than 5% of its deposit per season.

## How we chose

We recorded six live price feeds from the rollup for 19 hours, from Saturday 19 December 2026, 09:39 UTC, to Sunday, 05:00 UTC. [`tools/sim`](../tools/sim) replayed the recording as 451 seasons per feed, through the same Rust code the program uses for prices, payouts and the bell. The best setting of each feed, with a fee of 2% and a deposit of 1,000 DEW:

| Feed     | Memory, factor | Storm wins, 95% interval | Storm payout P10 / P50 / P90 | Pool, % of the deposit |
| -------- | -------------- | ------------------------ | ---------------------------- | ---------------------- |
| **SOL**  | 300 s, × 0.82  | 49% [44, 54]             | 0.21 / 0.50 / 0.81           | −4.0                   |
| FARTCOIN | 600 s, × 0.75  | 49% [44, 55]             | 0.19 / 0.50 / 0.82           | −4.3                   |
| BTC      | 300 s, × 0.80  | 51% [46, 56]             | 0.20 / 0.51 / 0.83           | −5.2                   |
| HYPE     | 300 s, × 0.85  | 50% [45, 55]             | 0.20 / 0.50 / 0.81           | −6.1                   |
| BONK     | 600 s, × 0.75  | 51% [46, 56]             | 0.19 / 0.51 / 0.90           | −9.2                   |
| WIF      | 900 s, × 0.65  | 50% [45, 55]             | 0.03 / 0.50 / 0.93           | −14.2                  |

The memory matters when the market falls asleep or wakes up. Split into four parts of five hours, Storm won 60, 50, 42 and 47% with 600 seconds and × 0.80, and 59, 53, 51 and 49% with 300 seconds and × 0.82.

## Who the pool loses to

The same SOL setting against different traders:

| Traders                                       | Pool, % of the deposit per season |
| --------------------------------------------- | --------------------------------- |
| Random traders only                           | +1.7                              |
| Random traders and one informed trader        | −4.0                              |
| One informed trader                           | −6.3                              |
| One informed trader, only the last 10 seconds | −8.7                              |

By the end of trading most of the season has been measured, and whoever reads the numbers knows more than the pool. The lock and the random bell limit this, and the fee pays for part of it. The rest is the price of a market that always quotes. A season can never cost the pool more than its deposit.

## Does the simulation tell the truth?

With the earlier settings we can compare. In 427 live seasons, 52 to 478, Storm won 42%, the simulation says 44%. Over seasons 28 to 481 the treasury lost 5.3% of the deposit per season, the simulation says 4.7%. The live traders were our bots and a few test players.

## After the change

Twenty seasons with the new settings, 488 to 507 on Sunday morning, were harder than the average. Storm won 5 of 20 and the pool lost 9.2% of its deposit per season, trading fees included as everywhere on this page. SOL moved in bursts that morning, so a season was often far calmer or far rougher than the minutes before it.

Replaying the same hours gives the simulator's answer: the pool loses 10 to 13% with the new settings and 9 to 14% with the old ones. Over the whole recording including that morning, Storm wins 49 to 51% with the new settings and 42 to 45% with the old ones, and the pool loses 4.3 to 4.9% against 4.9 to 5.4%. The ranges are three runs with different random bells and traders. So we kept the new settings, and a bad hour can cost the pool twice its average.

## What this does not show

The settings were chosen on the same recording that the tables describe, and it covers one weekend. New data can give other numbers, as the first morning shows. The simulation assumes an exact crank, no network delay and instant randomness.
