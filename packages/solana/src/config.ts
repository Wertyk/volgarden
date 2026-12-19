import {
  type Address,
  address,
  createKeyPairSignerFromBytes,
  createKeyPairSignerFromPrivateKeyBytes,
  createSolanaRpc,
  getAddressEncoder,
  getProgramDerivedAddress,
} from "@solana/kit";
import { WIF } from "./addresses";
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
  feed = WIF,
  program = VOLGARDEN_PROGRAM_ADDRESS,
  baseRpc = "https://api.devnet.solana.com",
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
export function createClients(c: GardenConfig): Clients {
  return { base: createSolanaRpc(c.baseRpc), rollup: createSolanaRpc(c.rollupRpc) };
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
