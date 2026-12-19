# VolGarden

Devnet integration probe for MagicBlock EU. It measures a ten-slot Hydra schedule against WIF/USD, tests scoped VRF and returns a sponsored guest account to Solana after ten owner-signed transactions.

## Build and test

Use Node 26, pnpm 12.26.0, Rust 1.89.0, Anchor CLI 1.2.2 and Solana CLI 4.1.2 with cargo-build-sbf. Run from this directory.

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm generate
```

`pnpm check` includes the SBF build, Rust tests, Clippy and MagicSVM. Use `pnpm build` for the program and IDL alone. Run `pnpm generate` after any IDL change. Anchor's initial key sync is disabled and the build discards the temporary SBF keypair. Use the existing external program keypair for deployment.

MagicSVM runs real instruction binaries with synthetic prices, manual Hydra triggers and a simulated VRF oracle. To test a different Hydra build, set `HYDRA_SO` to its absolute path and run `pnpm test:svm`. The simulator uses the host compiler bundled with platform-tools v1.57.

## Devnet

Set `KEYS_DIR` to a directory outside the repository containing funded devnet CLI keypairs `deployer.json` (admin) and `sponsor.json` (guest rent and VRF request). Set `PROGRAM_KEYPAIR` to the external file for `F5J65tGUThpX7szCtzoMovezq3rewatkMQmZy3pBDRxa`.

```sh
solana program deploy --url "${BASE_RPC:-https://api.devnet.solana.com}" \
  --keypair "$KEYS_DIR/deployer.json" --program-id "$PROGRAM_KEYPAIR" target/deploy/volgarden.so
pnpm spike
```

Optional `BASE_RPC`, `ER_RPC` and `ER_WS` override Solana devnet and the HTTPS/WSS endpoints at `devnet-eu.magicblock.app`. The runner checks the EU validator identity. Use a public ER URL because explorer links include it.

Run one instance. Repeat `pnpm spike` after interruption. Keep `evidence/spike.state.json` for recovery. A fresh public salt and the sponsor seed derive the unfunded guest signer. No key is saved. The runner cancels the crank after 1,000 observed ticks and leaves the probe delegated. To stop it early, use `pnpm spike --cancel`. Archive the journal and report after completion before starting a new measurement.

`evidence/spike.json` reports adjacent slot gaps, missed updates via the difference between elapsed and observed ticks, and the on-chain lifetime maximum. Latencies include RPC time. Recovered pokes are excluded from the median. Resumed VRF timing includes downtime. Clock drift is ER whole seconds converted to milliseconds minus local receipt time. Balance arrays are ordered Solana first, then ER.
