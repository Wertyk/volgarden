# VolGarden

**Everyone bets on where the price goes. Here you trade how hard it shakes.**

VolGarden is a live volatility market on a MagicBlock Ephemeral Rollup. A season lasts two minutes. Buy **Storm** if you expect SOL to shake harder than usual, **Calm** if you expect it to stay quiet. The garden on the screen is drawn from the same on-chain numbers that decide your payout.

**Play:** [volgarden.fly.dev](https://volgarden.fly.dev) · no wallet, no SOL, no pop-ups. One click creates a player with 1,000 DEW, a devnet test token with no value. The sponsor account pays for it, within daily limits.

**Video:** [66 seconds, one live season](https://youtu.be/Z13ci7wvTuE) · [file](VolGarden-demo.mp4)

**Pitch:** [PDF](VolGarden-pitch.pdf) · [PowerPoint with speaker notes](VolGarden-pitch.pptx)

## A season in four steps

| Step    | Seconds     | What happens                                                                                                |
| ------- | ----------- | ----------------------------------------------------------------------------------------------------------- |
| Trade   | 0–89        | Buy and sell Storm and Calm against an on-chain pool. The share price is the volatility the market expects. |
| Lock    | 90–119      | Trading is closed. The program keeps reading the oracle.                                                    |
| Bell    | after 120   | A verifiable random number picks which of the last 30 seconds was the closing bell.                         |
| Harvest | right after | Shares turn back into DEW. One Storm and one Calm always pay exactly 1 DEW together.                        |

The payout is a smooth curve, not a coin flip. With `v` the volatility measured up to the bell and `K` the level that was normal when the season opened:

```
Storm pays  v² / (v² + K²)        Calm pays  K² / (v² + K²)
```

`v` is realised variance per second: the program compares the price with its previous reading about ten times a second, adds up the squared returns until the end of the bell second, and divides by the number of seconds. A single return counts for at most 2%. A calm market and a wild market can end at the same price. Only `v` tells them apart.

`K` is a smoothed average of the same variance before the season, times a factor the market is configured with. Recent minutes weigh most. The site shows both as basis points over two minutes, because `5.2 bp` is easier to read than a variance.

## Why this needs an ephemeral rollup

Realised volatility is a sum over every price move, so someone has to look at the price all the time. On Solana itself a season would mean about 1,200 paid transactions from a bot that everybody has to trust. Here the program looks by itself.

| MagicBlock part                         | What it does in VolGarden                                                                                                                                                                                     | Without it                                              |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| **Ephemeral Rollup**                    | The market and all players are delegated. Trades, ticks, the bell and harvests run there without network fees.                                                                                                | Players pay for every trade and need SOL.               |
| **Hydra crank**                         | Calls `tick` every 10 slots, about every 100 ms. No player and no bot can call it. If the crank is silent for at least 100 slots, the market admin may tick instead, and the price still comes from the feed. | A trusted bot decides which prices count.               |
| **Pyth Lazer price feed on the rollup** | The program reads the SOL/USD account directly and checks its address, owner and age.                                                                                                                         | Prices are passed in by a client.                       |
| **VRF**                                 | Picks the bell second after trading has closed.                                                                                                                                                               | Whoever sends the last transaction can time the result. |
| **Commit and undelegate**               | Your balance returns to Solana and you withdraw DEW to any wallet.                                                                                                                                            | Points in a database.                                   |

Your key is created in the browser and holds no SOL. It signs your trades on the rollup directly. You pay no network fee. The market itself charges 2% in DEW on a buy or a sale, and the fee goes to the treasury. The server pays only for what happens on Solana: joining and withdrawing.

## Check it, do not trust it

```sh
python3 -I scripts/verify.py --last 1
```

The verifier is one Python file with no dependencies. It downloads the successful transactions of a season from the rollup, replays the recorded oracle prices and recomputes the sum of squares, the bell from the VRF bytes, the payout curve and every harvest. Then it compares them with what the program recorded. It shares no code with the program. What it has to take on trust is printed in every report: the rollup's history, the oracle's prices, the program's check of the VRF signature, and what the season opened with: the pool deposit, the settings and the usual volatility. The `/proof` page of the site shows the same reports. [`evidence/`](evidence) holds them with the prices and trades they were computed from. A complete check needs the transaction history of the rollup.

## Measured on devnet

Seasons 53 to 512 ran back to back for 16 hours, from Saturday afternoon to Sunday morning, and none was void. The server was restarted once, in the middle of season 487, and finished that season. [`evidence/seasons.csv`](evidence/seasons.csv) lists the results, and the verifier recomputes any of them by number. Two blocks of twenty consecutive seasons, 30 to 49 and 488 to 507, are stored in [`evidence/`](evidence) with every price reading and trade:

|                                                         |                                   |
| ------------------------------------------------------- | --------------------------------- |
| Seasons recomputed by the verifier without a difference | 40 of 40                          |
| Void seasons, in these 40 and in all 461 of the list    | 0                                 |
| Fresh price readings in these seasons                   | 47,809                            |
| Time between two readings, median / worst               | 10 / 51 slots, about 100 / 510 ms |
| From the request for randomness to the bell, median     | 2 slots                           |
| Network fees paid by players on the rollup              | 0                                 |
| Seasons won by Storm, in these 40 / in the whole list   | 16 of 40 / 195 of 461             |

[`docs/MARKET.md`](docs/MARKET.md) explains how the settings of the market were chosen, how much the pool loses to informed traders, and how live seasons compare with the simulation.

## Addresses

|                    |                                                                                                                                                                                                    |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Program            | [`F5J65tGUThpX7szCtzoMovezq3rewatkMQmZy3pBDRxa`](https://explorer.solana.com/address/F5J65tGUThpX7szCtzoMovezq3rewatkMQmZy3pBDRxa?cluster=devnet)                                                  |
| Market (delegated) | [`CQ6Hen1nt3LhdYQCcWL9nrSuv3Vxx44P7Hiwa8WHzyrt`](https://explorer.solana.com/address/CQ6Hen1nt3LhdYQCcWL9nrSuv3Vxx44P7Hiwa8WHzyrt?cluster=custom&customUrl=https%3A%2F%2Fdevnet-eu.magicblock.app) |
| DEW mint           | [`8JJ8fhiGKswzT3b27rPiZzGwi3nPvEuyWbzRLY1bk1pW`](https://explorer.solana.com/address/8JJ8fhiGKswzT3b27rPiZzGwi3nPvEuyWbzRLY1bk1pW?cluster=devnet)                                                  |
| DEW vault          | [`69KBxNnaptdRGJE2SPMdqoWcxBduge5kPYgLd1JXT9Lv`](https://explorer.solana.com/address/69KBxNnaptdRGJE2SPMdqoWcxBduge5kPYgLd1JXT9Lv?cluster=devnet)                                                  |
| Rollup             | `https://devnet-eu.magicblock.app`, validator `MEUGGrYPxKk17hCr7wpT6s8dtNokZj5U2L57vjYMS8e`                                                                                                        |

## The money

- Every share is backed. The vault on Solana holds player balances + treasury + the collateral of the season + payouts that are not harvested yet. The operator command `pnpm market audit` checks this to the last unit. It needs the market's admin key file and reads both networks, so run it on a quiet market.
- All money is integer. Fees round up, what a trade or a claim pays rounds down. Storm's payout rounds down and Calm gets the rest, so a pair is exactly 1 DEW.
- If the program measured fewer than 100 of the 120 seconds, or no bell arrives within ten minutes after the season, it is void and both sides pay 0.50.
- Prices older than five seconds are refused, and a season opens only right after a fresh reading.

## What it does not do

- It runs on devnet with a worthless test token. The program has had no external security audit.
- The season pool is seeded by the treasury and loses money to well-informed traders, above all just before the lock. The random bell and the fee reduce this and do not remove it. [`docs/MARKET.md`](docs/MARKET.md) says how much.
- The four residents of the garden are bots. They are marked as bots everywhere and keep the market from being empty.
- The admin can change the parameters between seasons, never during one. The admin also maintains the crank: it can stop it, and it can take readings itself once the crank has been silent for 100 slots. The price then still comes from the feed and the bell from the VRF, but missing readings change the measured shaking, and fewer than 100 measured seconds void the season. Gaps are visible: the verifier reports the longest one of every season.

## How it is built

```
Browser ── device key ──▶ Ephemeral Rollup: market, players, ticks, trades, bell, harvest
   │                             ▲ Hydra crank · Pyth Lazer feed · VRF
   └── join / withdraw ─▶ server (pays Solana fees, keeper, bots) ──▶ Solana devnet: vault, mint
```

Dependencies point inwards only.

| Folder                                               | Role                                                                                           |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| [`crates/domain`](crates/domain)                     | The market in pure Rust: phases, pool, payouts, sampling. No Solana inside.                    |
| [`programs/volgarden`](programs/volgarden)           | Anchor adapter: checks accounts, calls the domain, stores the result.                          |
| [`packages/domain`](packages/domain)                 | The same formulas in TypeScript for quotes. Checked against vectors written by the Rust tests. |
| [`packages/application`](packages/application)       | Use cases and ports: join, trade, cash out, keeper, bots.                                      |
| [`packages/solana`](packages/solana)                 | Adapters: Codama client, `@solana/kit`, WebSocket.                                             |
| [`apps/web`](apps/web), [`apps/server`](apps/server) | React site, Hono server.                                                                       |
| [`tools/sim`](tools/sim)                             | Replays recorded prices to choose the market parameters.                                       |

## Run it

Node 26, pnpm 12.26, Python 3.11 or newer, Rust 1.89, Anchor 1.2.2 and Solana CLI 4.1.2. The site alone needs only Node and pnpm, the verifier only Python.

```sh
pnpm install --frozen-lockfile
pnpm check                                # lint, types of the packages, unit tests, verifier tests, program build, Rust and MagicSVM tests
pnpm --filter @volgarden/web check        # types and build of the site, the same for @volgarden/server
pnpm --filter @volgarden/web test:e2e     # browser tests, once Playwright's Chromium is installed
pnpm --filter @volgarden/web dev          # then open /?fake=live to see the site without a network
```

Running your own market and server, with all settings and operator commands, is described in [docs/OPERATIONS.md](docs/OPERATIONS.md).

## Licence

[MIT](LICENSE). Borrowed patterns and their licences are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
