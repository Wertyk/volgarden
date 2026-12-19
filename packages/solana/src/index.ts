import {
  delegateBufferPdaFromDelegatedAccountAndOwnerProgram,
  delegationMetadataPdaFromDelegatedAccount,
  delegationRecordPdaFromDelegatedAccount,
} from "@magicblock-labs/ephemeral-rollups-kit";
import { type Address, address, getAddressEncoder, getProgramDerivedAddress } from "@solana/kit";
import { VOLGARDEN_PROGRAM_ADDRESS } from "./generated";

export { DELEGATION_PROGRAM_ID } from "@magicblock-labs/ephemeral-rollups-kit";
export * from "./generated";
export * from "./transactions";

export const VALIDATOR = address("MEUGGrYPxKk17hCr7wpT6s8dtNokZj5U2L57vjYMS8e");
export const WIF = address("Cy6KSY9DCcJ5HiKL3H4ir6XiSC1PczCCJj7LEe9Y8A7x");
export const HYDRA = address("eHyd5BU8QffvHi4GnXwxrK4WpS7pM2x9UGKHBWii7mf");

export function delegationAddresses(account: Address) {
  return Promise.all([
    delegateBufferPdaFromDelegatedAccountAndOwnerProgram(account, VOLGARDEN_PROGRAM_ADDRESS),
    delegationRecordPdaFromDelegatedAccount(account),
    delegationMetadataPdaFromDelegatedAccount(account),
  ]);
}

export async function crankAddress(probe: Address, feed: Address) {
  const encoder = getAddressEncoder();
  const [crank] = await getProgramDerivedAddress({
    programAddress: HYDRA,
    seeds: ["crank", encoder.encode(probe), encoder.encode(feed)],
  });
  return crank;
}
