import {
  type Address,
  address,
  type Base58EncodedBytes,
  containsBytes,
  getBase58Decoder,
  getBase64Encoder,
} from "@solana/kit";
import type { PlayerLocation, PlayerStore } from "@volgarden/application";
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

interface RawAccount {
  owner: string;
  data: readonly [string, string];
}
const decode = getBase64Encoder();
const marketDecoder = getMarketDecoder();
const playerDecoder = getPlayerDecoder();
export function readMarket(c: GardenConfig, value: RawAccount | null): Market {
  if (!value || value.owner !== c.program || value.data[1] !== "base64")
    throw Error("Market unavailable");
  const bytes = decode.encode(value.data[0]);
  if (bytes.length !== marketDecoder.fixedSize || !containsBytes(bytes, MARKET_DISCRIMINATOR, 0))
    throw Error("Invalid market account");
  const account = marketDecoder.decode(bytes);
  if (
    account.admin !== c.admin ||
    account.feed !== c.feed ||
    account.mint !== c.mint ||
    account.state.phase > 2
  )
    throw Error("Market mismatch");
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
  if (!value || value.owner !== c.program || value.data[1] !== "base64")
    throw Error("Player unavailable");
  const bytes = decode.encode(value.data[0]);
  if (bytes.length !== playerDecoder.fixedSize || !containsBytes(bytes, PLAYER_DISCRIMINATOR, 0))
    throw Error("Invalid player account");
  const data = playerDecoder.decode(bytes);
  if (data.market !== c.market || (owner && owner !== data.owner)) throw Error("Player mismatch");
  return { ...data.state, owner: data.owner };
}
export async function fetchAccount(
  rpc: GardenRpc,
  key: Address,
  commitment: "processed" | "confirmed" = "confirmed",
  signal = AbortSignal.timeout(10000),
) {
  return rpc.getAccountInfo(key, { encoding: "base64", commitment }).send({ abortSignal: signal });
}
export class SolanaPlayerStore implements PlayerStore {
  constructor(
    private readonly c: GardenConfig,
    private readonly clients: Clients,
  ) {}
  async locate(id: string): Promise<PlayerLocation> {
    const owner = address(id);
    const key = await this.c.player(owner);
    const { value } = await fetchAccount(this.clients.base, key);
    if (!value) return { where: "missing" };
    if (value.owner === this.c.program)
      return { where: "base", player: readPlayer(this.c, value, owner) };
    if (value.owner !== DELEGATION_PROGRAM_ID) throw Error("Invalid player owner");
    const er = await fetchAccount(this.clients.rollup, key, "processed");
    if (er.value?.owner !== this.c.program) return { where: "pending" };
    return { where: "rollup", player: readPlayer(this.c, er.value, owner) };
  }
  async tradeState(id: string) {
    const owner = address(id);
    const {
      value: [market, player],
    } = await this.clients.rollup
      .getMultipleAccounts([this.c.market, await this.c.player(owner)], {
        encoding: "base64",
        commitment: "processed",
      })
      .send({ abortSignal: AbortSignal.timeout(5000) });
    return {
      market: marketView(readMarket(this.c, market)),
      player: readPlayer(this.c, player, owner),
    };
  }
  async scan(layer: keyof Clients) {
    // Discriminator (8 bytes), owner (32 bytes), then market.
    const rows = await this.clients[layer]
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
      .send({ abortSignal: AbortSignal.timeout(15000) });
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
