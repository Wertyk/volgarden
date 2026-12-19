import {
  type Address,
  getAddressDecoder,
  getBase64Encoder,
  isAddress,
  isOffCurveAddress,
} from "@solana/kit";
import { GameError } from "@volgarden/application";
import { fetchAccount } from "./accounts";
import {
  type GardenConfig,
  type GardenRpc,
  SYSTEM_PROGRAM,
  TOKEN_PROGRAM,
  tokenAccount,
} from "./config";

export function validDestination(
  c: GardenConfig,
  account: { owner: string; data: readonly [string, string] } | null,
  recipient?: Address,
) {
  if (recipient && isOffCurveAddress(recipient)) return false;
  if (!account) return !!recipient;
  if (account.owner !== TOKEN_PROGRAM || account.data[1] !== "base64") return false;
  const bytes = getBase64Encoder().encode(account.data[0]);
  const decode = getAddressDecoder();
  return (
    bytes.length === 165 &&
    bytes[108] === 1 &&
    decode.decode(bytes) === c.mint &&
    (!recipient || decode.decode(bytes, 32) === recipient)
  );
}

export function requireWallet(to: Address) {
  if (isOffCurveAddress(to))
    throw new GameError(
      "destination",
      "This is a token account that does not exist yet. Enter a wallet address.",
    );
}

export async function resolveDestination(
  c: GardenConfig,
  rpc: GardenRpc,
  to: string,
  sponsor?: Address,
) {
  const invalid = () =>
    new GameError("destination", "Enter a wallet address or an active DEW token account.");
  if (!isAddress(to) || to === sponsor || to === c.vault) throw invalid();
  const { value } = await fetchAccount(rpc, to);
  if (value?.owner === TOKEN_PROGRAM) {
    if (!validDestination(c, value)) throw invalid();
    return { target: to, destination: to, existing: true };
  }
  if (value && (value.owner !== SYSTEM_PROGRAM || value.executable || value.data[0]))
    throw invalid();
  requireWallet(to);
  const destination = await tokenAccount(to, c.mint);
  if (
    destination === c.vault ||
    !validDestination(c, (await fetchAccount(rpc, destination)).value, to)
  )
    throw invalid();
  return { target: to, destination, existing: false };
}
