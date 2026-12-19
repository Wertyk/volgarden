# VolGarden

**Everyone bets on where the price goes. Here you trade how hard it shakes.**

VolGarden is a live volatility market on a MagicBlock Ephemeral Rollup. A season lasts two minutes. Buy **Storm** if you expect SOL to shake harder than usual, **Calm** if you expect it to stay quiet. The garden on the screen is drawn from the same on-chain numbers that decide your payout.

**Play:** _link after the deployment_ · no wallet, no SOL, no pop-ups: one click gives you 1,000 DEW (a devnet test token with no value).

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

`v` is realised variance: the program compares the price with its previous reading about ten times a second and adds up the squared returns. A calm market and a wild market can end at the same price. Only `v` tells them apart.

## Why this needs an ephemeral rollup

Realised volatility is a sum over every price move, so someone has to look at the price all the time. On Solana itself a season would mean about 1,200 paid transactions from a bot that everybody has to trust. Here the program looks by itself.

| MagicBlock part                         | What it does in VolGarden                                                                                                                                             | Without it                                              |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| **Ephemeral Rollup**                    | The market and all players are delegated. Trades, ticks, the bell and harvests run there with zero fees.                                                              | Players pay for every trade and need SOL.               |
| **Hydra crank**                         | Calls `tick` every 10 slots, about every 100 ms. Only the crank can call it. If it is silent for 100 slots, anyone may tick, and the price still comes from the feed. | A trusted bot decides which prices count.               |
| **Pyth Lazer price feed on the rollup** | The program reads the SOL/USD account directly and checks its address, owner and age.                                                                                 | Prices are passed in by a client.                       |
| **VRF**                                 | Picks the bell second after trading has closed.                                                                                                                       | Whoever sends the last transaction can time the result. |
| **Commit and undelegate**               | Your balance returns to Solana and you withdraw DEW to any wallet.                                                                                                    | Points in a database.                                   |

Your key is created in the browser and holds no SOL. It signs trades on the rollup directly. The server pays only for what happens on Solana: joining and withdrawing.

## Check it, do not trust it

```sh
python3 -I scripts/verify.py --last 1
```

The verifier is one Python file with no dependencies. It downloads every transaction of a season from the rollup, replays it and recomputes the sum of squares, the bell from the VRF bytes, the payout curve and every harvest. Then it compares them with what the program recorded. It shares no code with the program. The [`/proof`](apps/web) page of the site shows the same reports, and [`evidence/`](evidence) holds them with their inputs.

## Measured on devnet

_Filled from `evidence/` after the final run._

## Addresses

|                    |                                                                                                                                                                                                    |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Program            | [`F5J65tGUThpX7szCtzoMovezq3rewatkMQmZy3pBDRxa`](https://explorer.solana.com/address/F5J65tGUThpX7szCtzoMovezq3rewatkMQmZy3pBDRxa?cluster=devnet)                                                  |
| Market (delegated) | [`CQ6Hen1nt3LhdYQCcWL9nrSuv3Vxx44P7Hiwa8WHzyrt`](https://explorer.solana.com/address/CQ6Hen1nt3LhdYQCcWL9nrSuv3Vxx44P7Hiwa8WHzyrt?cluster=custom&customUrl=https%3A%2F%2Fdevnet-eu.magicblock.app) |
| DEW mint           | [`8JJ8fhiGKswzT3b27rPiZzGwi3nPvEuyWbzRLY1bk1pW`](https://explorer.solana.com/address/8JJ8fhiGKswzT3b27rPiZzGwi3nPvEuyWbzRLY1bk1pW?cluster=devnet)                                                  |
| DEW vault          | [`69KBxNnaptdRGJE2SPMdqoWcxBduge5kPYgLd1JXT9Lv`](https://explorer.solana.com/address/69KBxNnaptdRGJE2SPMdqoWcxBduge5kPYgLd1JXT9Lv?cluster=devnet)                                                  |
| Rollup             | `https://devnet-eu.magicblock.app`, validator `MEUGGrYPxKk17hCr7wpT6s8dtNokZj5U2L57vjYMS8e`                                                                                                        |

## The money

- Every share is backed. The vault on Solana always holds player balances + treasury + the collateral of the season. `pnpm market audit` checks this on the live market to the last unit.
- All money is integer. Every division rounds in favour of the pool.
- If the program measured fewer than 100 of the 120 seconds, or no bell arrives within ten minutes after the season, it is void and both sides pay 0.50.
- `K` follows the last ten minutes of the feed, so “usual” means usual for now.
- Prices older than five seconds are refused, and a season opens only right after a fresh reading.

## What it does not do

- It runs on devnet with a worthless test token. The program has had no external security audit.
- The season pool is seeded by the treasury and can lose money to well-informed traders, above all just before the lock. The random bell and the fee reduce this and do not remove it. The measured loss is in the table above.
- The four residents of the garden are bots. They are marked as bots everywhere and keep the market from being empty.
- The verifier trusts the rollup's transaction history, the oracle's prices and the program's check of the VRF signature. It says so in every report.
- The admin can change the parameters between seasons, never during one.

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

Node 26, pnpm, Rust 1.89, Anchor 1.2.2 and Solana CLI 4.1.2.

```sh
pnpm install --frozen-lockfile
pnpm check                                # lint, types, all tests, program build, MagicSVM
pnpm --filter @volgarden/web dev          # then open /?fake=live to see the site without a network
```

Running your own market, the server settings and the operator commands are in [docs/OPERATIONS.md](docs/OPERATIONS.md).

## Licence

[MIT](LICENSE). Borrowed patterns and their licences are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
