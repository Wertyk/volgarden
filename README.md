# VolGarden

VolGarden is a devnet volatility market on MagicBlock EU. A ten-slot Hydra crank samples an oracle feed, traders buy Storm and Calm shares, and scoped VRF selects a settlement checkpoint. DEW is a six-decimal SPL test token with no monetary value.

## Build and test

Use Node 26, pnpm 12.26.0, Rust 1.89.0, Anchor CLI 1.2.2 and Solana CLI 4.1.2 with cargo-build-sbf. Run from this directory.

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm generate
```

`pnpm check` includes the SBF build, Rust tests, Clippy and MagicSVM. Use `pnpm build` for the program and IDL alone. Run `pnpm generate` after any IDL change. Anchor's initial key sync is disabled and the build discards the temporary SBF keypair. Use the existing external program keypair for deployment.

MagicSVM runs real instruction binaries with synthetic prices, manual Hydra triggers and a simulated VRF oracle. To test a different Hydra build, set `HYDRA_SO` to its absolute path and run `pnpm test:svm`. The simulator uses the host compiler bundled with platform-tools v1.57.

## Verify a season

Use Python 3.11 or newer from the repository root. The independent verifier needs only the standard library and read access to the rollup.

```sh
python3 -I scripts/verify.py --season 8
python3 -I scripts/verify.py --last 20 --save
python3 -I -m unittest discover -s scripts/tests
```

The defaults select the SOL/USD market on MagicBlock EU devnet. Use `--market` and `--rpc` to change them. Use a public RPC URL because the report includes it in links and commands. The first check of season 8 took 31 seconds for 1,377 transactions. A repeat took 3.6 seconds using the temporary SQLite cache. Older seasons require more signature pages.

The script trusts the rollup history and account state, oracle prices and publication times, the program’s VRF signature check and the background rate at opening. It replays successful invocations, checks the settlement against the market’s result ring when available, and accounts for every position through the last harvest. For new seasons, `SeasonOpened.last_tick_at` records when the previous price was observed. It must fall in the opening second or the preceding second. The publication must be fresh at both observation and opening. Reports for the earlier event layout explicitly disclose that the observation time was unavailable. Tick gaps are exact in slots. Millisecond estimates use the elapsed seconds and slots from opening to settlement.

Exit code `0` means verified, `1` indicates a mismatch, and `2` indicates incomplete history, pending settlement or harvests, or an invocation error. Only verified seasons are saved to `evidence/season-<N>.json`. Rebuild the web app with `pnpm --filter @volgarden/web build` to include new reports on `/proof`.

## Lifecycle

Initialize the market with its admin and feed address on Solana, then delegate it and schedule ticks on the rollup. Pin that market address in clients. Use the current market crank sequence to derive the next Hydra address. Cancel a missing or obsolete crank before scheduling its replacement. The market funds five crank rentals and permits ten explicit market commits. Player exits are independent of this counter.

A sponsor can join a player on Solana. The player's device signs trades on the rollup. Anyone can request a bell and harvest settled shares into the player's balance. The owner exits on the rollup before withdrawing on Solana and can rejoin without receiving another grant.

The Rust simulator tests check the vault after every transaction. MagicSVM 0.3.1 leaves stale delegation records after exit. The harness verifies that ownership returned to VolGarden, then removes only the two stale DLP accounts before testing withdrawal and rejoin. The independent replay in `tests-magicsvm/tests/support/replay.rs` uses the IDL and transaction logs to verify a full season. Run `RUST_TEST_NOCAPTURE=1 pnpm test:svm` to print compute budgets and join size.

`evidence/spike.json` preserves the earlier EU integration measurements.

## Shared TypeScript

- `@volgarden/domain` provides chain-independent views, quotes, settlement and the season clock. Pass whole Unix seconds as bigint. Amounts use six decimals. Prices, fee fractions and slippage use integer millionths. A successful quote includes the post-trade reserves. Check `ok` before using `out`.
- `@volgarden/application` exports the ports, `JoinGame`, `PlaceTrade`, `CashOut`, `Leaderboard`, `RunKeeper` and `RunBots`. Call `run` for player actions and rankings. Feed fresh snapshots to keeper `step` periodically even when notifications stop. Call bot `step(market, visitors)` on visitor changes as well. Bots wait four idle seconds and pause 2.5–5.7 seconds between decisions. Gross purchases across all bot generations are capped at 60% of the opening seed. The first 20% is available immediately and another 40% unlocks over 90 seconds. Sales do not restore the budget. Individual orders use 1–6% of current collateral.
- `@volgarden/solana` exports the Codama client, `createConfig({ admin })`, `createClients`, `SolanaMarketFeed`, `SolanaPlayerStore`, `SolanaGameActions`, `TransactionSender`, `decodeEvents`, `signerFromBytes` and runtime adapters. Call `actions.senders.rollup.keepWarm()` while trading and invoke its returned cleanup function on teardown. With a warm blockhash, submission uses one RPC request. The fresh quote, confirmation and event readback make separate reads.

Keep the sponsor key on the server. A device can supply a remote sponsor through the kit `TransactionPartialSigner` interface. Owner signatures stay on the device. A withdrawal accepts a DEW token account or a wallet address. For a wallet, the sponsor funds idempotent creation of its DEW token account in the same transaction.

Use one durable `cashJournal(storage, config, owner)` per player. The storage adapter needs synchronous `getItem` and `setItem` methods. Give each withdrawal a unique request ID. Under the same cross-tab lock, call `CashOut.start(request)` for a new ID and `resume(request)` only for the outstanding ID. The journal stores completed IDs, used withdrawal blockhashes and the pending signature and expiry before broadcast. After a definite refusal, `cancel(id)` closes the request with `cancelled: true`. Use a new ID to correct the destination or call `JoinGame.run` to return without paying. An unknown payment must be reconciled before cancellation. If history has expired and the balance changed, check that signature before authorizing another payment. Season rankings use the most recent season recorded on each player account. Historical rankings across re-entry into newer seasons need archived events.

For a visitor order, set `Intent.minOut` to the absolute minimum from the displayed quote. For a 1% tolerance, use `quote.out * 99n / 100n`. The client checks this limit on the next read and sends the same limit on chain. Keep a `ChainTime` instance per market to interpolate from `lastAt` between updates.

## Sponsorship

Before leaving the rollup, check `GET /api/capacity`. The `withdraw` boolean accounts for the caller's IP quota, global limits, concurrent work and the cost of token account creation. This check is advisory. Each rejoin and withdrawal has its own rolling quotas of 20 per IP per hour, 120 per hour globally and 400 per day globally. Set `REJOIN_PER_IP`, `REJOIN_PER_HOUR`, `REJOIN_PER_DAY` or the corresponding `WITHDRAW_` settings to override them. Joins have separate limits.

Each operation reserves lamports above the sponsor floor until confirmation, failure or expiry. The budgets are 12,000,000 for a first join, 9,000,000 for rejoining, 3,000,000 for a withdrawal with account creation and 50,000 for a direct token transfer. The SQLite receipts retain ambiguous submissions across restarts.

When the sponsor refuses before broadcast, propagate `destination`, `invalid`, `limit` or `sponsor` as a `GameError` with that code. Keep the pending signature on `network`, `pending` or a lost response. Both `pending` and `limit` include `retryAfterSeconds`.

## Market operator

The orchestrator runs `pnpm market <command>` with `KEYS_DIR` pointing outside the repository. The CLI uses `keeper.json` in Solana CLI format as the market admin and fee payer. The default network is Solana devnet with the MagicBlock EU rollup and SOL/USD feed. Override endpoints with `BASE_RPC`, `BASE_WS`, `ER_RPC` and `ER_WS`. Keep `PROGRAM` and `FEED` consistent across commands. Changing the admin or feed selects a different market.

| Command      | Behavior                                                                                 |
| ------------ | ---------------------------------------------------------------------------------------- |
| `init`       | Create the market, mint and vault once. `TREASURY` defaults to 1000000000000 base units. |
| `delegate`   | Delegate the initialized market. Allow time for rollup activation.                       |
| `schedule`   | Schedule only when there is no recorded crank.                                           |
| `status`     | Show addresses, phase, settings, balances, crank health, slot gap and fresh price age.   |
| `set-config` | Update only supplied settings while idle.                                                |
| `cancel`     | Cancel a recorded crank, including one whose account has disappeared.                    |
| `repair`     | Schedule a missing crank or replace a silent one after more than 100 slots.              |
| `commit`     | Target `COMMIT_NUMBER` from 1 through 10, default 1. Reuse it for retries.               |
| `audit`      | Compare the vault with player balances, treasury, collateral and all escrows.            |

For initialization and configuration, set `RATE_WINDOW` in seconds, `STRIKE_MUL_PPM` and `FEE_PPM` in millionths, and `SEED_MAX` in base units. Defaults are 600, 1000000, 10000 and 5000000000 respectively. Run admin commands serially. The CLI checks `COMMIT_NUMBER` against the counter before submitting. Concurrent commands can read the same counter and consume two commits. After an uncertain response check `status` and the original transaction before retrying. Audit a quiet market because the two RPC snapshots are independent. The audit prints integer base units and exits with code 1 for a nonzero difference. A player visible on both layers after exit counts once using the Solana balance.
