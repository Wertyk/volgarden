import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { address, type KeyPairSigner } from "@solana/kit";
import { RunGarden } from "@volgarden/application";
import {
  createClients,
  fetchAccount,
  SolanaGameActions,
  SolanaMarketFeed,
  SolanaPlayerStore,
  systemClock,
  systemRandom,
  TransactionSender,
} from "@volgarden/solana";
import { deriveBot, loadConfig } from "./config";
import { CoSigner, relayChain } from "./cosign";
import { logGarden, RollupSender } from "./garden-log";
import { http } from "./http";
import { Live } from "./live";
import type { Log } from "./log";
import { MarketLoop } from "./loop";
import { Sponsor } from "./sponsor";

export async function compose(
  env: Record<string, string | undefined>,
  log: Log,
  filename = "spending.sqlite",
) {
  const { config, admin, sponsor, botSeed, limits, port, fly } = await loadConfig(env);
  const clients = createClients(config);
  const { base } = clients;
  const store = new SolanaPlayerStore(config, clients);
  const feed = new SolanaMarketFeed(config, clients.rollup);
  const botKeys = new Map<string, KeyPairSigner>();
  const actions = new SolanaGameActions(
    config,
    clients,
    {
      sponsor,
      admin,
      get owners() {
        return [...botKeys.values()];
      },
      beforeTrade: async () => {
        if (!garden.canSendTrade()) throw Error("Bot order expired");
      },
    },
    {
      base: new TransactionSender(base, "base"),
      rollup: new RollupSender(clients.rollup, "rollup"),
    },
  );
  const balance = async () =>
    (
      await base
        .getBalance(sponsor.address, { commitment: "confirmed" })
        .send({ abortSignal: AbortSignal.timeout(2500) })
    ).value;
  const db = new DatabaseSync(filename);
  const spending = new Sponsor(
    db,
    {
      balance,
      exists: async (owner) =>
        !!(await fetchAccount(base, await config.player(address(owner)))).value,
      status: (tx) => actions.status("base", tx),
      join: async (owner, save, kind) => {
        const season_id = loop.seasonId?.toString() ?? null;
        const signature = await actions.joinWithReceipt(owner, save);
        log({
          event: kind === "bot" ? "bot_joined" : "player_joined",
          action: "join",
          season_id,
          signature,
        });
        return signature;
      },
    },
    limits,
  );
  const relay = new CoSigner(config, sponsor, relayChain(config, base, store));
  const client = (ip: string) =>
    createHmac("sha256", botSeed).update(`volgarden/quota/${ip}`).digest("hex");
  const observed = logGarden(actions, store, log);
  const garden: RunGarden = await RunGarden.create({
    ...observed,
    clock: systemClock,
    random: systemRandom,
    derive: async (name, generation) => {
      const key = await deriveBot(botSeed, name, generation);
      botKeys.set(key.address, key);
      return key.address;
    },
    join: async (owner) => {
      await spending.joinBot(owner);
    },
    changed: () => live.changed(),
  });
  const live = new Live(
    (count) => garden.visitors(count),
    () => garden.labels(),
    () => garden.botsReady,
  );
  const loop = new MarketLoop(feed, (snapshot) => observed.step(garden, snapshot), log);
  let healthBalance: Promise<string | null> | undefined;
  let refreshAt = 0;
  const app = http({
    seasonId: () => loop.seasonId,
    config,
    sponsor: sponsor.address,
    fly,
    log,
    live,
    root: fileURLToPath(new URL("../../web/dist/", import.meta.url)),
    capacity: (ip) => spending.capacity(client(ip)),
    join: (owner, ip) => spending.join(owner, client(ip)),
    relay: (kind, packet, ip) =>
      spending.relay(client(ip), (reserve) => relay.send(kind, packet, reserve), kind),
    health: async () => {
      if (!healthBalance || Date.now() >= refreshAt) {
        refreshAt = Date.now() + 15000;
        healthBalance = balance().then(
          (value) => String(value),
          () => null,
        );
      }
      const sponsorLamports = await healthBalance;
      return { ...loop.crankHealth(), sponsorLamports };
    },
  });
  return {
    app,
    seasonId: () => loop.seasonId,
    port,
    start: () => loop.start(),
    stop: () => {
      spending.stop();
      live.close();
      garden.visitors(0);
      return loop.stop();
    },
    dispose: () => {
      db.close();
      botSeed.fill(0);
    },
  };
}
