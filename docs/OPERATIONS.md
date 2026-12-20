# Operating VolGarden

Details for people who run, change or integrate VolGarden. Start with the [README](../README.md) for what it is and how to check it. All commands run from the repository root.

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
python3 -I scripts/verify.py --season 49
python3 -I scripts/verify.py --last 20 --save
python3 -I -m unittest discover -s scripts/tests
```

The defaults select the SOL/USD market on MagicBlock EU devnet. Use `--market` and `--rpc` to change them. Use a public RPC URL because the report includes it in links and commands. A season has about 1,300 transactions, and its first check takes about half a minute, also long after the season. The verifier jumps to the season instead of reading the idle time after it. If the node refuses such a jump, it falls back to reading backwards, which takes longer. Repeats use a temporary SQLite cache.

The script trusts the rollup history and account state, oracle prices and publication times, the program’s VRF signature check, and the pool deposit, settings and background rate at opening. It replays successful invocations, checks the settlement against the market’s result ring when available, and accounts for every position through the last harvest. For new seasons, `SeasonOpened.last_tick_at` records when the previous price was observed. It must fall in the opening second or the preceding second. The publication must be fresh at both observation and opening. For seasons 1 to 27, which used an earlier event layout, the report says that the observation time was unavailable. Tick gaps are exact in slots. Millisecond estimates use the elapsed seconds and slots from opening to settlement.

Exit code `0` means verified, `1` indicates a mismatch, and `2` indicates incomplete history, pending settlement or harvests, or an invocation error. `--save` writes every finished check to `evidence/season-<N>.json`, including a mismatch. An incomplete check is printed and never replaces a file. Rebuild the web app with `pnpm --filter @volgarden/web build` to include new reports on `/proof`.

## Lifecycle

Initialize the market with its admin and feed address on Solana, then delegate it and schedule ticks on the rollup. Pin that market address in clients. Use the current market crank sequence to derive the next Hydra address. Cancel a missing or obsolete crank before scheduling its replacement. The market funds five crank rentals and permits ten explicit market commits. Player exits are independent of this counter.

A sponsor can join a player on Solana. The player's device signs trades on the rollup. Anyone can request a bell and harvest settled shares into the player's balance. The owner exits on the rollup before withdrawing on Solana and can rejoin without receiving another grant.

The Rust simulator tests check the vault after every transaction. MagicSVM 0.3.1 leaves stale delegation records after exit. The harness verifies that ownership returned to VolGarden, then removes only the two stale DLP accounts before testing withdrawal and rejoin. The independent replay in `tests-magicsvm/tests/support/replay.rs` uses the IDL and transaction logs to verify a full season. Run `RUST_TEST_NOCAPTURE=1 pnpm test:svm` to print compute budgets and join size.

`evidence/spike.json` preserves the earlier EU integration measurements.

## Shared TypeScript

- `@volgarden/domain` provides chain-independent views, quotes, settlement and the season clock. Pass whole Unix seconds as bigint. Amounts use six decimals. Prices, fee fractions and slippage use integer millionths. A successful quote includes the post-trade reserves. Check `ok` before using `out`.
- `@volgarden/application` exports the ports, `JoinGame`, `PlaceTrade`, `CashOut`, `Leaderboard`, `RunKeeper` and `RunBots`. Call `run` for player actions and rankings. Feed fresh snapshots to keeper `step` periodically even when notifications stop. Call bot `step(market, visitors)` on visitor changes as well. Bots wait four idle seconds and pause 2.5–5.7 seconds between decisions. Gross purchases across all bot generations are capped at 60% of the opening seed. The first 20% is available immediately and another 40% unlocks over 90 seconds. Sales do not restore the budget. Individual orders use 1–6% of current collateral.
- `@volgarden/solana` exports the Codama client, `createConfig({ admin })`, `createClients`, `SolanaMarketFeed`, `SolanaPlayerStore`, `SolanaGameActions`, `TransactionSender`, `decodeEvents`, `signerFromBytes` and runtime adapters. Call `actions.senders.rollup.keepWarm()` while trading and invoke its returned cleanup function on teardown. With a warm blockhash, submission uses one RPC request. The fresh quote, confirmation and event readback make separate reads.

Keep the sponsor key on the server. A device can supply a remote sponsor through the kit `TransactionPartialSigner` interface. The owner's private key stays on the device. For rejoining and withdrawing the browser sends a transaction that the owner has already signed, and the server checks it and adds the sponsor's signature. A withdrawal accepts a DEW token account or a wallet address. For a wallet, the sponsor funds idempotent creation of its DEW token account in the same transaction.

Use one durable `cashJournal(storage, config, owner)` per player. The storage adapter needs synchronous `getItem` and `setItem` methods. Give each withdrawal a unique request ID. Under the same cross-tab lock, call `CashOut.start(request)` for a new ID and `resume(request)` only for the outstanding ID. The journal stores completed IDs, used withdrawal blockhashes and the pending signature and expiry before broadcast. After a definite refusal, `cancel(id)` closes the request with `cancelled: true`. Use a new ID to correct the destination or call `JoinGame.run` to return without paying. An unknown payment must be reconciled before cancellation. If history has expired and the balance changed, check that signature before authorizing another payment. Season rankings use the most recent season recorded on each player account. Historical rankings across re-entry into newer seasons need archived events.

For a visitor order, set `Intent.minOut` to the absolute minimum from the displayed quote. For a 1% tolerance, use `quote.out * 99n / 100n`. The client checks this limit on the next read and sends the same limit on chain. An order expires five seconds after the click, and the browser checks the quoted season and the trading window again before signing and before sending. The program itself does not take an expected season, so an order that is already on its way can still open the next one. The site then says so. Keep a `ChainTime` instance per market to interpolate from `lastAt` between updates.

## Sponsorship

Before leaving the rollup, check `GET /api/capacity`. The `withdraw` boolean accounts for the quotas of both the withdrawal and the return to the rollup, concurrent work and their combined cost. This check is advisory and reserves nothing. If the return fails after the payment, the payment stays complete and the return can be retried. Each rejoin and withdrawal has its own rolling quotas of 20 per IP per hour, 120 per hour globally and 400 per day globally. Set `REJOIN_PER_IP`, `REJOIN_PER_HOUR`, `REJOIN_PER_DAY` or the corresponding `WITHDRAW_` settings to override them. Joins have separate limits.

Each operation reserves lamports above the sponsor floor until confirmation, failure or expiry. The budgets are 12,000,000 for a first join, 9,000,000 for rejoining, 3,000,000 for a withdrawal with account creation and 50,000 for a direct token transfer. The SQLite receipts retain ambiguous submissions across restarts.

When the sponsor refuses before broadcast, propagate `destination`, `invalid`, `limit` or `sponsor` as a `GameError` with that code. Keep the pending signature on `network`, `pending` or a lost response. Both `pending` and `limit` include `retryAfterSeconds`.

## Run the server

The server needs a market that is initialized, delegated and scheduled. It serves the built site, sponsors joins and withdrawals, and runs the keeper and the bots. [`apps/server/.env.example`](../apps/server/.env.example) lists every setting.

| Setting        | Meaning                                                                                                                               |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `SPONSOR_KEY`  | Pays Solana fees and rent for visitors. 64-byte JSON array from the Solana CLI, or a Base64 32-byte seed.                             |
| `ADMIN_KEY`    | The market admin, same formats. Repairs the crank. Use a different key from the sponsor.                                              |
| `BOT_SEED`     | Same formats, for example the output of `openssl rand -base64 32`. The bots' keys are derived from it. It must differ from both keys. |
| `MARKET_ADMIN` | Public address of the admin. Together with `FEED` it selects the market, so it has to match the one used for `init`.                  |

```sh
pnpm --filter @volgarden/web build
pnpm --filter @volgarden/server build
node apps/server/dist/server.mjs        # with the settings in the environment
```

`spending.sqlite` is created in the working directory. It holds quotas and unfinished sponsor payments, so keep it between restarts and run one server per market. If the file is lost, for example with the disk of a Machine, the daily quotas start again from zero. The balance floor of the sponsor does not depend on the file and is what finally limits the cost, so keep only as much devnet SOL on that account as you are ready to spend. On Fly.io that means one Machine: deploy with `--ha=false` and set the keys with `fly secrets set`. The Machine stops when nobody has the site open. A season left unfinished is settled when the next visitor wakes the Machine, as void if its deadline has passed.

The web build uses `SITE_URL` for the canonical link and preview image. It defaults to `https://volgarden.fly.dev` and accepts an HTTPS origin without a path, credentials, query or fragment. For a custom domain, run `fly deploy --ha=false --build-arg SITE_URL=https://garden.example`. For a local build, run `SITE_URL=https://garden.example pnpm --filter @volgarden/web build`. Rebuild the image when the public origin changes.

### Server event log

The server writes one JSON event per line to stdout. On Fly.io, use `fly logs`. For `bot_deferred`, `keeper_retry`, `snapshot_failed`, `step_failed` and `request_failed`, read `reason` together with `action` and `season_id`. The season is null before the first snapshot. When a transaction signature is present, check its status before taking action. A timeout alone cannot tell you whether the transaction landed.

| Reason                                       | Source and what to check                                                                                                                                      |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `timeout`                                    | An RPC read, send, confirmation or fetch deadline elapsed. Check RPC latency.                                                                                 |
| `aborted`                                    | Node or the HTTP client cancelled the request. Check for shutdown or cancellation.                                                                            |
| `network_<code>`                             | Node or Undici reported a DNS or connection failure. The suffix identifies the system error.                                                                  |
| `http_<status>`                              | The RPC endpoint returned an HTTP status. Check rate limits for `http_429` and service availability for `http_503`.                                           |
| `rpc_<code>`                                 | A JSON-RPC error. `rpc_-32005` means the node is unhealthy. `rpc_-32002` means preflight failed. A known refusal or expiry inside preflight takes precedence. |
| `transaction_expired`                        | Kit reported that the last valid block height passed or the node could not find the blockhash. Check blockhash freshness and node lag.                        |
| `transaction_failed`                         | The sender saw a failed transaction without a recognized VolGarden error. Inspect the transaction by signature.                                               |
| `order_expired`                              | The bot could no longer trade at the pre-send check. Check the trading window, reserves and visitor activity.                                                 |
| `TradingClosed`, `Slippage`, `SeasonChanged` | Known program, quote and application errors keep their names. Compare the order with the current market state.                                                |
| `Limited`, `LowSponsorBalance`               | Check the sponsor's quotas and available funds.                                                                                                               |
| `JoinPending`, `Duplicate`                   | Check the pending receipt or an earlier submission.                                                                                                           |
| `Refused`, `InvalidConfig`                   | Check request validity or server configuration.                                                                                                               |
| `unexpected_<Class>`                         | Investigate the failing action. `unexpected_Error` also covers unsafe class names. `unexpected_NonError` covers unrecognized thrown values.                   |

For `network_`, check DNS for `EAI_AGAIN` and `ENOTFOUND`, routing for `EHOSTDOWN`, `EHOSTUNREACH`, `ENETDOWN`, `ENETRESET` and `ENETUNREACH`, and the connection for `ECONNABORTED`, `ECONNREFUSED`, `ECONNRESET`, `EPIPE` and `UND_ERR_SOCKET`.

The [generated program errors](../packages/solana/src/generated/errors/volgarden.ts) list on-chain names. Local checks also supply `SeasonChanged`, `InvalidSlippage`, `BotGrantTooSmall`, `InvalidMarket`, `InvalidPlayer`, `DestinationUnavailable` and `destination`.

Process events `startup_failed`, `server_error`, `uncaught` and `rejection` use the same reasons. The logger follows up to 16 errors in a cause chain and stops at cycles. It accepts only known codes, HTTP statuses from 100 to 599, negative RPC codes of up to five digits and alphanumeric class names of up to 31 characters starting with a capital letter. It omits error text, URLs, headers, keys, visitor addresses and request bodies.

## Market operator

The operator runs `pnpm market <command>` with `KEYS_DIR` pointing outside the repository. The CLI uses `keeper.json` in Solana CLI format as the market admin and fee payer. The default network is Solana devnet with the MagicBlock EU rollup and SOL/USD feed. Override endpoints with `BASE_RPC`, `BASE_WS`, `ER_RPC` and `ER_WS`. Keep `PROGRAM` and `FEED` consistent across commands. Changing the admin or feed selects a different market.

| Command      | Behavior                                                                                 |
| ------------ | ---------------------------------------------------------------------------------------- |
| `init`       | Create the market, mint and vault once. `TREASURY` defaults to 1000000000000 base units. |
| `delegate`   | Delegate the initialized market. Allow time for rollup activation.                       |
| `schedule`   | Schedule only when there is no recorded crank.                                           |
| `status`     | Show addresses, phase, settings, balances, crank health, slot gap and fresh price age.   |
| `set-config` | Update only supplied settings while idle.                                                |
| `cancel`     | Cancel a recorded crank, including one whose account has disappeared.                    |
| `repair`     | Schedule a missing crank or replace a silent one after at least 100 slots.               |
| `commit`     | Target `COMMIT_NUMBER` from 1 through 10, default 1. Reuse it for retries.               |
| `audit`      | Compare the vault with player balances, treasury, collateral and all escrows.            |

For initialization and configuration, set `RATE_WINDOW` in seconds, `STRIKE_MUL_PPM` and `FEE_PPM` in millionths, and `SEED_MAX` in base units. Defaults are 600, 1000000, 10000 and 5000000000 respectively. Run admin commands serially. The CLI checks `COMMIT_NUMBER` against the counter before submitting. Concurrent commands can read the same counter and consume two commits. After an uncertain response check `status` and the original transaction before retrying. Audit a quiet market because the two RPC snapshots are independent. The audit prints integer base units and exits with code 1 for a nonzero difference. A player visible on both layers after exit counts once using the Solana balance.
