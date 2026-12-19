import {
  type Address,
  address,
  getAddressEncoder,
  getProgramDerivedAddress,
  getU64Encoder,
} from "@solana/kit";
import {
  findBufferPlayerPda,
  findDelegationMetadataPlayerPda,
  findDelegationRecordPlayerPda,
  VOLGARDEN_PROGRAM_ADDRESS,
} from "./generated";

export const DELEGATION_PROGRAM_ID = address("DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh");

export const VALIDATOR = address("MEUGGrYPxKk17hCr7wpT6s8dtNokZj5U2L57vjYMS8e");
export const SOL_USD = address("ENYwebBThHzmzwPLAQvCucUTsjyfBSZdD9ViXksS4jPu");
export const WIF = address("Cy6KSY9DCcJ5HiKL3H4ir6XiSC1PczCCJj7LEe9Y8A7x");
export const HYDRA = address("eHyd5BU8QffvHi4GnXwxrK4WpS7pM2x9UGKHBWii7mf");

export async function delegationAddresses(
  player: Address,
  programAddress: Address = VOLGARDEN_PROGRAM_ADDRESS,
) {
  const dlp = { programAddress: DELEGATION_PROGRAM_ID };
  const [[buffer], [record], [metadata]] = await Promise.all([
    findBufferPlayerPda({ player }, { programAddress }),
    findDelegationRecordPlayerPda({ player }, dlp),
    findDelegationMetadataPlayerPda({ player }, dlp),
  ]);
  return [buffer, record, metadata] as const;
}

export async function crankAddress(market: Address, sequence: bigint) {
  const encoder = getAddressEncoder();
  const seed = new Uint8Array(32);
  seed.set(getU64Encoder().encode(sequence));
  const [crank] = await getProgramDerivedAddress({
    programAddress: HYDRA,
    seeds: ["crank", encoder.encode(market), seed],
  });
  return crank;
}
