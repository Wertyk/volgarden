import type { KeyPairSigner } from "@solana/kit";
import {
  defaultConfig,
  MAX_U64,
  type MarketView,
  type PlayerView,
  phaseAt,
  SHARE,
  stormPricePpm,
} from "@volgarden/domain";
import {
  type Clients,
  DELEGATION_PROGRAM_ID,
  fetchAccount,
  findBufferMarketPda,
  type GardenConfig,
  getCommitMarketInstruction,
  getDelegateMarketInstructionAsync,
  getInitializeInstructionAsync,
  getSetConfigInstruction,
  marketView,
  readMarket,
  type SolanaGameActions,
  SolanaPlayerStore,
} from "@volgarden/solana";

type Env = Record<string, string | undefined>;
interface Context {
  c: GardenConfig;
  admin: KeyPairSigner;
  clients: Clients;
  actions: SolanaGameActions;
  env: Env;
}
export const commands = [
  "init",
  "delegate",
  "schedule",
  "status",
  "set-config",
  "cancel",
  "repair",
  "commit",
  "audit",
] as const;
export type Command = (typeof commands)[number];

function integer(env: Env, name: string, fallback: bigint, low = 0n, high = MAX_U64) {
  const raw = env[name] ?? String(fallback);
  if (!/^\d+$/.test(raw)) throw Error(`Invalid ${name}`);
  const n = BigInt(raw);
  if (n < low || n > high) throw Error(`Invalid ${name}`);
  return n;
}
export function settings(env: Env, current = defaultConfig) {
  return {
    rateWindow: Number(integer(env, "RATE_WINDOW", BigInt(current.rateWindow), 1n, 1800n)),
    strikeMulPpm: integer(env, "STRIKE_MUL_PPM", current.strikeMulPpm, 1n),
    feePpm: integer(env, "FEE_PPM", current.feePpm, 0n, 999999n),
    seedMax: integer(env, "SEED_MAX", current.seedMax, 100n * SHARE),
  };
}
export function auditBalances(
  m: MarketView,
  players: { rollup: PlayerView[]; base: PlayerView[] },
  vault: bigint,
) {
  const sum = (rows: PlayerView[]) => rows.reduce((total, p) => total + p.balance, 0n);
  const rollup = sum(players.rollup);
  const base = sum(players.base);
  const escrows = m.results.reduce((sum, r) => sum + r.escrow, 0n);
  const { treasury, collateral } = m;
  const liabilities = rollup + base + treasury + collateral + escrows;
  return {
    rollupPlayers: players.rollup.length,
    basePlayers: players.base.length,
    rollup,
    base,
    treasury,
    collateral,
    escrows,
    liabilities,
    vault,
    difference: vault - liabilities,
  };
}

function status(m: MarketView, slot: bigint) {
  const now = BigInt(Math.floor(Date.now() / 1000));
  const silent = slot - m.lastTickSlot;
  return {
    ...phaseAt(m, now),
    season: m.seasonId,
    openPositions: m.openPositions,
    treasury: m.treasury,
    collateral: m.collateral,
    stormPricePpm: stormPricePpm(m),
    strike: m.strike,
    rate: m.meter.rate,
    price: m.meter.prevPrice,
    measuredSeconds: m.meter.measuredSeconds,
    samples: m.meter.samples,
    staleTicks: m.meter.staleTicks,
    coveredSeconds: m.coveredSeconds,
    slot,
    crank: m.crank,
    crankSequence: m.crankSequence,
    crankHealth: !m.crank ? "unscheduled" : silent >= 100n ? "silent" : "healthy",
    slotsSinceTick: m.lastTickSlot ? silent : null,
    lastFreshTickAgeSeconds: m.meter.samples ? now - m.meter.lastTickAt : null,
    config: m.config,
  };
}

export async function runCommand(command: Command, { c, admin, clients, actions, env }: Context) {
  const { market, feed, program } = c;
  const options = { programAddress: program };
  const base = await fetchAccount(clients.base, market);
  const delegated = base.value?.owner === DELEGATION_PROGRAM_ID;
  if (base.value && !delegated) readMarket(c, base.value);
  const unchanged = { changed: false };
  if (command === "init") {
    if (base.value) return unchanged;
    const config = settings(env);
    const treasury = integer(env, "TREASURY", 1000000n * SHARE);
    const ix = await getInitializeInstructionAsync(
      { admin, feed, treasury, ...config, feePpm: Number(config.feePpm) },
      options,
    );
    return { signature: await actions.senders.base.send(admin, [ix]) };
  }
  if (!base.value) {
    if (command === "status") return { initialized: false };
    throw Error("Initialize the market first");
  }
  if (command === "delegate") {
    if (delegated) return unchanged;
    const [bufferMarket] = await findBufferMarketPda({ market }, options);
    const ix = await getDelegateMarketInstructionAsync(
      { admin, market, feed, bufferMarket, ownerProgram: program },
      options,
    );
    return { signature: await actions.senders.base.send(admin, [ix]) };
  }
  if (!delegated && command !== "status" && command !== "audit")
    throw Error("Delegate the market first");
  if (command === "schedule" || command === "cancel" || command === "repair") {
    const signature = await actions.manageCrank(command);
    return signature ? { signature } : unchanged;
  }
  const current = delegated ? await fetchAccount(clients.rollup, market, "processed") : base;
  const account = readMarket(c, current.value);
  if (delegated && account.delegated !== 1) throw Error("Waiting for market delegation");
  const m = marketView(account);
  switch (command) {
    case "status":
      return {
        delegated,
        feed,
        mint: c.mint,
        vault: c.vault,
        commits: account.marketCommits,
        ...status(m, current.context.slot),
      };
    case "set-config": {
      const next = settings(env, m.config);
      if (
        next.rateWindow === m.config.rateWindow &&
        next.strikeMulPpm === m.config.strikeMulPpm &&
        next.feePpm === m.config.feePpm &&
        next.seedMax === m.config.seedMax
      )
        return unchanged;
      if (m.phase !== "idle") throw Error("Wait for the market to become idle");
      const ix = getSetConfigInstruction(
        { admin, market, ...next, feePpm: Number(next.feePpm) },
        options,
      );
      return { signature: await actions.senders.rollup.send(admin, [ix]) };
    }
    case "commit": {
      // Target a specific ordinal. A retry of the same command cannot spend the next one.
      const target = Number(integer(env, "COMMIT_NUMBER", 1n, 1n, 10n));
      if (account.marketCommits >= target) return unchanged;
      if (account.marketCommits + 1 !== target) throw Error("Cannot skip commit numbers");
      const ix = getCommitMarketInstruction({ admin, market }, options);
      return { signature: await actions.senders.rollup.send(admin, [ix]), commit: target };
    }
    case "audit": {
      const [players, vault] = await Promise.all([
        new SolanaPlayerStore(c, clients).allPlayers(),
        clients.base
          .getTokenAccountBalance(c.vault, { commitment: "confirmed" })
          .send({ abortSignal: AbortSignal.timeout(10000) }),
      ]);
      return auditBalances(m, players, BigInt(vault.value.amount));
    }
  }
}
