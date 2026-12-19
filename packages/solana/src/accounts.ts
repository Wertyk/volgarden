import {
  type Address,
  address,
  type Base58EncodedBytes,
  containsBytes,
  getBase58Decoder,
  getBase64Encoder,
} from "@solana/kit";
import { GameError, type PlayerLocation, type PlayerStore } from "@volgarden/application";
import { hasPosition, type MarketView, type PlayerView } from "@volgarden/domain";
import { DELEGATION_PROGRAM_ID } from "./addresses";
import { type Clients, type GardenConfig, type GardenRpc, SYSTEM_PROGRAM } from "./config";
import {
  getMarketDecoder,
  getPlayerDecoder,
  MARKET_DISCRIMINATOR,
  type Market,
  PLAYER_DISCRIMINATOR,
} from "./generated";
import { readRpc } from "./runtime";

interface RawAccount {
  owner: string;
  data: readonly [string, string];
}
const decode = getBase64Encoder();
const marketDecoder = getMarketDecoder();
const playerDecoder = getPlayerDecoder();
export function readMarket(c: GardenConfig, value: RawAccount | null): Market {
  if (!value) throw Error("Market unavailable");
  if (value.owner !== c.program || value.data[1] !== "base64")
    throw new GameError("InvalidMarket", "Invalid market account");
  const bytes = decode.encode(value.data[0]);
  if (bytes.length !== marketDecoder.fixedSize || !containsBytes(bytes, MARKET_DISCRIMINATOR, 0))
    throw new GameError("InvalidMarket", "Invalid market account");
  const account = marketDecoder.decode(bytes);
  if (
    account.admin !== c.admin ||
    account.feed !== c.feed ||
    account.mint !== c.mint ||
    account.state.phase > 2
  )
    throw new GameError("InvalidMarket", "Market mismatch");
  return account;
}
export function marketView(m: Market): MarketView {
  const { k, publishedAt, secondClosed, meter, phase, results, config, ...state } = m.state;
  const { lastTickSlot, crank, crankSequence, seasonSamples, bellAttempt } = m;
  if (secondClosed > 1) throw Error("Invalid meter state");
  return {
    ...state,
    meter: { ...meter, publishedAt, secondClosed: secondClosed === 1 },
    phase: (["idle", "live", "drawing"] as const)[phase],
    strike: k,
    config: { ...config, feePpm: BigInt(config.feePpm) },
    lastTickSlot,
    crank: crank === SYSTEM_PROGRAM ? null : crank,
    crankSequence,
    seasonSamples,
    bellAttempt,
    results: results
      .filter((r) => r.seasonId !== 0n)
      .map(({ k, v, void: flag, voidReason, padding: _, ...r }) => {
        if (
          flag > 1 ||
          (voidReason !== 0 && voidReason !== 1 && voidReason !== 2) ||
          (flag === 1) !== (voidReason !== 0)
        )
          throw Error("Invalid season result");
        return { ...r, rate: v, strike: k, void: flag === 1, voidReason };
      }),
  };
}

function readPlayer(c: GardenConfig, value: RawAccount | null, owner?: Address): PlayerView {
  if (!value) throw Error("Player unavailable");
  if (value.owner !== c.program) throw new GameError("InvalidPlayer", "Invalid player owner");
  if (value.data[1] !== "base64") throw new GameError("InvalidPlayer", "Invalid player account");
  const bytes = decode.encode(value.data[0]);
  if (bytes.length !== playerDecoder.fixedSize || !containsBytes(bytes, PLAYER_DISCRIMINATOR, 0))
    throw new GameError("InvalidPlayer", "Invalid player account");
  const data = playerDecoder.decode(bytes);
  if (data.market !== c.market || (owner && owner !== data.owner))
    throw new GameError("InvalidPlayer", "Player mismatch");
  return { ...data.state, owner: data.owner };
}
export async function fetchAccount(
  rpc: GardenRpc,
  key: Address,
  commitment: "processed" | "confirmed" = "confirmed",
  signal?: AbortSignal,
) {
  const read = (abortSignal: AbortSignal) =>
    rpc.getAccountInfo(key, { encoding: "base64", commitment }).send({ abortSignal });
  return signal ? read(signal) : readRpc(read);
}
export class SolanaPlayerStore implements PlayerStore {
  constructor(
    private readonly c: GardenConfig,
    private readonly clients: Clients,
  ) {}
  async locate(id: string, remainingMs?: number): Promise<PlayerLocation> {
    const owner = address(id);
    return readRpc<PlayerLocation>(async (signal) => {
      const key = await this.c.player(owner);
      const { value } = await fetchAccount(this.clients.base, key, "confirmed", signal);
      if (!value) return { where: "missing" };
      if (value.owner !== DELEGATION_PROGRAM_ID)
        return { where: "base", player: readPlayer(this.c, value, owner) };
      const er = await fetchAccount(this.clients.rollup, key, "processed", signal);
      if (!er.value || er.value.owner === DELEGATION_PROGRAM_ID) return { where: "pending" };
      return { where: "rollup", player: readPlayer(this.c, er.value, owner) };
    }, remainingMs);
  }
  async tradeState(id: string) {
    const owner = address(id);
    const key = await this.c.player(owner);
    const {
      value: [market, player],
    } = await readRpc((abortSignal) =>
      this.clients.rollup
        .getMultipleAccounts([this.c.market, key], {
          encoding: "base64",
          commitment: "processed",
        })
        .send({ abortSignal }),
    );
    return {
      market: marketView(readMarket(this.c, market)),
      player: readPlayer(this.c, player, owner),
    };
  }
  async scan(layer: keyof Clients) {
    // Discriminator (8 bytes), owner (32 bytes), then market.
    const rows = await readRpc((abortSignal) =>
      this.clients[layer]
        .getProgramAccounts(this.c.program, {
          encoding: "base64",
          commitment: layer === "base" ? "confirmed" : "processed",
          filters: [
            { dataSize: BigInt(playerDecoder.fixedSize) },
            {
              memcmp: {
                offset: 0n,
                encoding: "base58",
                bytes: getBase58Decoder().decode(PLAYER_DISCRIMINATOR) as Base58EncodedBytes,
              },
            },
            {
              memcmp: {
                offset: 40n,
                encoding: "base58",
                bytes: this.c.market as string as Base58EncodedBytes,
              },
            },
          ],
        })
        .send({ abortSignal }),
    );
    return rows.map(({ account }) => readPlayer(this.c, account));
  }
  async openPositions() {
    return (await this.scan("rollup")).filter(hasPosition);
  }
  async allPlayers() {
    const [rollup, base] = await Promise.all([this.scan("rollup"), this.scan("base")]);
    // A recently exited PDA can linger in the ER cache.
    const exited = new Set(base.map((p) => p.owner));
    return { rollup: rollup.filter((p) => !exited.has(p.owner)), base };
  }
  async leaderboard() {
    const { rollup, base } = await this.allPlayers();
    return [...rollup, ...base];
  }
}
