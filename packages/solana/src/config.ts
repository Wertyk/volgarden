import {
  type Address,
  address,
  createDefaultRpcTransport,
  createKeyPairSignerFromBytes,
  createKeyPairSignerFromPrivateKeyBytes,
  createSolanaRpc,
  createSolanaRpcFromTransport,
  getAddressEncoder,
  getProgramDerivedAddress,
  isJsonRpcPayload,
  isSolanaError,
  type RpcTransport,
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
} from "@solana/kit";
import { SOL_USD } from "./addresses";
import {
  findAuthorityPda,
  findMarketPda,
  findMintPda,
  findPlayerPda,
  VOLGARDEN_PROGRAM_ADDRESS,
} from "./generated";

export const TOKEN_PROGRAM = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const ASSOCIATED_TOKEN_PROGRAM = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const SYSTEM_PROGRAM = address("11111111111111111111111111111111");

export async function tokenAccount(owner: Address, mint: Address) {
  const enc = getAddressEncoder();
  const [ata] = await getProgramDerivedAddress({
    programAddress: ASSOCIATED_TOKEN_PROGRAM,
    seeds: [enc.encode(owner), enc.encode(TOKEN_PROGRAM), enc.encode(mint)],
  });
  return ata;
}
const defaultBase = "https://rpc.magicblock.app/devnet";
export const readFallback = (url: string) =>
  url === defaultBase ? "https://api.devnet.solana.com" : undefined;

export interface Network {
  admin: Address;
  feed: Address;
  program: Address;
  baseRpc: string;
  baseWs: string;
  rollupRpc: string;
  rollupWs: string;
}
export async function createConfig({
  admin,
  feed = SOL_USD,
  program = VOLGARDEN_PROGRAM_ADDRESS,
  baseRpc = defaultBase,
  baseWs = baseRpc.replace(/^http/, "ws"),
  rollupRpc = "https://devnet-eu.magicblock.app",
  rollupWs = rollupRpc.replace(/^http/, "ws"),
}: Partial<Network> & Pick<Network, "admin">) {
  const options = { programAddress: program };
  const [market] = await findMarketPda({ admin, feed }, options);
  const [[authority], [mint]] = await Promise.all([
    findAuthorityPda({ market }, options),
    findMintPda({ market }, options),
  ]);
  const vault = await tokenAccount(authority, mint);
  const player = async (owner: Address) => (await findPlayerPda({ market, owner }, options))[0];
  return {
    admin,
    feed,
    program,
    baseRpc,
    baseWs,
    rollupRpc,
    rollupWs,
    market,
    authority,
    mint,
    vault,
    player,
  };
}
export type GardenConfig = Awaited<ReturnType<typeof createConfig>>;
export type GardenRpc = ReturnType<typeof createSolanaRpc>;
export interface Clients {
  base: GardenRpc;
  rollup: GardenRpc;
}
function retryDelay(header: string | null, attempt: number) {
  const after = !header
    ? 0
    : /^\d+$/.test(header)
      ? Number(header) * 1000
      : Date.parse(header) - Date.now();
  return Math.max(after || 0, 100 * 2 ** attempt) + Math.floor(Math.random() * 100);
}

function pause(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted();
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    function cancel() {
      clearTimeout(timer);
      reject(signal?.reason);
    }
    signal?.addEventListener("abort", cancel, { once: true });
  });
}

type RpcRequest = Parameters<RpcTransport>[0];
async function readWithBackoff<T>(transport: RpcTransport, request: RpcRequest) {
  for (let attempt = 0; ; attempt++) {
    request.signal?.throwIfAborted();
    try {
      return await transport<T>(request);
    } catch (error) {
      if (
        attempt >= 2 ||
        !isSolanaError(error, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR) ||
        error.context.statusCode !== 429
      )
        throw error;
      const delay = retryDelay(error.context.headers.get("Retry-After"), attempt);
      // A timeout beyond the signed timer range fires immediately on Node.
      if (delay > 2147483647) throw error;
      await pause(delay, request.signal);
    }
  }
}

function baseTransport(url: string): RpcTransport {
  const primary = createDefaultRpcTransport({ url });
  const alternate = readFallback(url);
  const fallback = alternate && createDefaultRpcTransport({ url: alternate });
  return async <T>(request: RpcRequest) => {
    const { payload, signal } = request;
    // A write can already have landed when the response is lost.
    if (
      !isJsonRpcPayload(payload) ||
      !(payload.method.startsWith("get") || payload.method === "isBlockhashValid")
    )
      return primary<T>(request);
    try {
      return await readWithBackoff<T>(primary, request);
    } catch (error) {
      if (!fallback || signal?.aborted) throw error;
      if (isSolanaError(error, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR)) {
        const { statusCode } = error.context;
        if (statusCode !== 429 && statusCode < 500) throw error;
      } else if (!(error instanceof TypeError)) throw error;
      return readWithBackoff<T>(fallback, request);
    }
  };
}

export function createClients(c: GardenConfig): Clients {
  return {
    base: createSolanaRpcFromTransport(baseTransport(c.baseRpc)),
    rollup: createSolanaRpc(c.rollupRpc),
  };
}

export async function signerFromBytes(input: unknown) {
  try {
    if (
      !(input instanceof Uint8Array || Array.isArray(input)) ||
      (input.length !== 32 && input.length !== 64)
    )
      throw Error();
    for (const b of input) if (!Number.isInteger(b) || b < 0 || b > 255) throw Error();
    const bytes = Uint8Array.from(input);
    try {
      return await (bytes.length === 32
        ? createKeyPairSignerFromPrivateKeyBytes(bytes)
        : createKeyPairSignerFromBytes(bytes));
    } finally {
      bytes.fill(0);
    }
  } catch {
    throw Error("Invalid signing key");
  }
}
