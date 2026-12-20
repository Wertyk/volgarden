import { address, createSignerFromKeyPair, isAddress } from "@solana/kit";
import { ChainTime, Leaderboard, retryRead } from "@volgarden/application";
import {
  cashJournal,
  createClients,
  createConfig,
  SolanaGameActions,
  SolanaMarketFeed,
  SolanaPlayerStore,
  systemClock,
} from "@volgarden/solana";
import { checkCapacity, findPayment, keyFor, post } from "./device";
import { type Label, Notice, type Session } from "./session";

interface PublicConfig extends Label {
  admin: string;
  feed: string;
  mint: string;
  sponsor: string;
  baseRpc: string;
  rollupRpc: string;
  baseWs: string;
  rollupWs: string;
}
export async function connect(origin = ""): Promise<Session> {
  const raw: PublicConfig = await retryRead(systemClock, async () => {
    const response = await fetch(`${origin}/api/config`, {
      signal: AbortSignal.timeout(3000),
      cache: "no-store",
    });
    if (!response.ok) throw Error("Configuration unavailable");
    return response.json();
  });
  if (!raw.baseRpc || !raw.rollupRpc || !raw.feed || !raw.program || !raw.admin)
    throw Error("Incomplete network");
  const config = await createConfig({
    ...raw,
    admin: address(raw.admin),
    feed: address(raw.feed),
    program: address(raw.program),
  });
  if (config.market !== raw.market || config.mint !== raw.mint) throw Error("Market mismatch");
  const clients = createClients(config);
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const feed = new SolanaMarketFeed(config, clients.rollup);
  const store = new SolanaPlayerStore(config, clients);
  const bots = raw.bots;
  const owners = new Set(bots.map((b) => b.owner));
  const ranks = new Leaderboard(store, owners);
  const events = typeof EventSource === "undefined" ? null : new EventSource(`${origin}/api/live`);
  events?.addEventListener("bots", (event) => {
    const incoming = JSON.parse(event.data);
    if (!Array.isArray(incoming)) return;
    for (const bot of incoming) {
      if (bot.owner && bot.name && !owners.has(bot.owner)) {
        bots.push(bot);
        owners.add(bot.owner);
      }
    }
  });
  events?.addEventListener("botsReady", (event) => {
    session.botsReady = event.data === "true";
  });
  events?.addEventListener("error", () => {
    session.botsReady = false;
  });
  const session: Session = {
    mode: "live",
    botsReady: raw.botsReady === true && !!events,
    feedAddress: config.feed,
    time: new ChainTime(),
    clock: systemClock,
    rollupRpc: config.rollupRpc,
    program: config.program,
    market: config.market,
    bots,
    feed,
    positions: () => store.openPositions(),
    ranks,
    device: async (create, sent) => {
      const pair = await keyFor(config.market, create).catch(() => {
        throw new Notice("Enable browser storage and use HTTPS to keep your device key.");
      });
      if (!pair) return;
      const signer = await createSignerFromKeyPair(pair);
      class BrowserActions extends SolanaGameActions {
        // CashOut runs this check on the rollup before every new exit,
        // including a resumed one after a definitively failed transaction.
        override async validateDestination(to: string) {
          await super.validateDestination(to);
          await checkCapacity();
        }
        override async join(owner: string) {
          signal.throwIfAborted();
          const signature = await post("join", { owner });
          if (signature) sent?.({ signature, layer: "base" });
        }
      }
      const actions = new BrowserActions(config, clients, {
        owners: [signer],
        sponsored: {
          sponsor: address(raw.sponsor),
          send: async (kind, transaction) => {
            signal.throwIfAborted();
            const signature = await post(kind, { transaction });
            if (!signature) throw Error("No confirmation");
            sent?.({ signature, layer: "base" });
            return signature;
          },
        },
      });
      // Signing and blockhash reads can outlive the page. Check again at
      // the sender's last hook before broadcasting any rollup instruction.
      const { rollup } = actions.senders;
      const send = rollup.send.bind(rollup);
      rollup.send = (payer, instructions, save, hashes, checkTrade) =>
        send(
          payer,
          instructions,
          async (tx) => {
            signal.throwIfAborted();
            await save?.(tx);
            signal.throwIfAborted();
          },
          hashes,
          checkTrade,
        );
      return {
        owner: signer.address,
        game: { actions, store, clock: systemClock },
        journal: cashJournal(localStorage, config, signer.address),
        findPayment: (state) => findPayment(clients.base, config, state, localStorage),
        validAddress: isAddress,
      };
    },
    close() {
      lifetime.abort();
      events?.close();
    },
  };
  return session;
}

export async function compose(): Promise<Session> {
  if (import.meta.env.DEV) {
    const mode = new URLSearchParams(location.search).get("fake");
    if (mode) return (await import("./fake")).fakeSession(mode);
  }
  return connect();
}

export async function recorded(): Promise<Session> {
  const recording = await retryRead(systemClock, async () => {
    // Even the uncompressed 1.6 MB replay needs about 13 s at 1 Mbit/s.
    const response = await fetch("/season.json", { signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Notice("Recording unavailable");
    return response.text();
  });
  const { decode, replay } = await import("./recording");
  return replay(decode(recording));
}
