import {
  AccountRole,
  type Address,
  address,
  appendTransactionMessageInstructions,
  type Blockhash,
  type BlockhashLifetimeConstraint,
  blockhash,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getPublicKeyFromAddress,
  getTransactionDecoder,
  getU32Decoder,
  getU64Decoder,
  type Instruction,
  partiallySignTransactionWithSigners,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type TransactionPartialSigner,
  verifySignature,
} from "@solana/kit";
import {
  ASSOCIATED_TOKEN_PROGRAM,
  type GardenConfig,
  SYSTEM_PROGRAM,
  TOKEN_PROGRAM,
  tokenAccount,
} from "./config";
import { requireWallet } from "./destination";
import {
  findBufferPlayerPda,
  getRejoinInstructionAsync,
  getWithdrawInstructionAsync,
  getWithdrawInstructionDataDecoder,
} from "./generated";

export type SponsoredKind = "rejoin" | "withdraw";
export type SendSponsored = (kind: SponsoredKind, base64: string) => Promise<string>;
export interface Sponsorship {
  sponsor: Address;
  send: SendSponsored;
}

// The ATA program's idempotent create and the payment must succeed atomically.
export function createAta(
  payer: Address,
  ata: Address,
  owner: Address,
  mint: Address,
): Instruction {
  return {
    programAddress: ASSOCIATED_TOKEN_PROGRAM,
    data: new Uint8Array([1]),
    accounts: [
      { address: payer, role: AccountRole.WRITABLE_SIGNER },
      { address: ata, role: AccountRole.WRITABLE },
      ...[owner, mint, SYSTEM_PROGRAM, TOKEN_PROGRAM].map((address) => ({
        address,
        role: AccountRole.READONLY,
      })),
    ],
  };
}

function compile(
  sponsor: Address,
  lifetime: BlockhashLifetimeConstraint | Blockhash,
  instructions: Instruction[],
) {
  // Only the hash is serialized. A height is needed separately for expiry tracking.
  const constraint =
    typeof lifetime === "string" ? { blockhash: lifetime, lastValidBlockHeight: 0n } : lifetime;
  return pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(sponsor, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(constraint, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
    compileTransaction,
  );
}
async function rejoin(c: GardenConfig, owner: TransactionPartialSigner, sponsor: Address) {
  const options = { programAddress: c.program };
  const player = await c.player(owner.address);
  const [bufferPlayer] = await findBufferPlayerPda({ player }, options);
  return getRejoinInstructionAsync(
    {
      player,
      bufferPlayer,
      market: c.market,
      ownerProgram: c.program,
      owner,
      payer: createNoopSigner(sponsor),
    },
    options,
  );
}
async function withdraw(
  c: GardenConfig,
  owner: TransactionPartialSigner,
  destination: Address,
  amount: bigint,
) {
  return getWithdrawInstructionAsync(
    { owner, destination, amount, market: c.market },
    { programAddress: c.program },
  );
}
async function encode(
  owner: TransactionPartialSigner,
  sponsor: Address,
  lifetime: BlockhashLifetimeConstraint | Blockhash,
  instructions: Instruction[],
) {
  if (owner.address === sponsor) throw Error("Distinct fee payer required");
  const signed = await partiallySignTransactionWithSigners(
    [owner],
    compile(sponsor, lifetime, instructions),
  );
  return getBase64EncodedWireTransaction(signed);
}
export async function buildRejoin(
  c: GardenConfig,
  owner: TransactionPartialSigner,
  sponsor: Address,
  lifetime: BlockhashLifetimeConstraint | Blockhash,
) {
  return encode(owner, sponsor, lifetime, [await rejoin(c, owner, sponsor)]);
}
// A wallet is the default. A caller that has checked an existing SPL account
// on L1 can instead supply its address directly and omit the creation.
export async function buildWithdraw(
  c: GardenConfig,
  owner: TransactionPartialSigner,
  sponsor: Address,
  destination: Address,
  amount: bigint,
  lifetime: BlockhashLifetimeConstraint | Blockhash,
  existingTokenAccount = false,
) {
  if (!existingTokenAccount) requireWallet(destination);
  const target = existingTokenAccount ? destination : await tokenAccount(destination, c.mint);
  const instructions: Instruction[] = existingTokenAccount
    ? []
    : [createAta(sponsor, target, destination, c.mint)];
  instructions.push(await withdraw(c, owner, target, amount));
  return encode(owner, sponsor, lifetime, instructions);
}

const compute = address("ComputeBudget111111111111111111111111111111");
const refuse = (error: "size" | "shape" | "signature" | "budget") => ({
  ok: false as const,
  error,
});

// Parse only the user choices. Recompile all metas, permissions, PDAs and
// instruction bytes, then compare the entire wire encoding, including lengths.
export async function checkSponsored(
  c: GardenConfig,
  kind: SponsoredKind,
  base64: string,
  sponsor: Address,
) {
  try {
    if (base64.length > 1644) return refuse("size");
    const bytes = getBase64Encoder().encode(base64);
    if (bytes.length > 1232) return refuse("size");
    if (bytes[0] !== 2) return refuse("shape");
    const transaction = getTransactionDecoder().decode(bytes);
    const message = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
    if (
      message.version !== 0 ||
      message.addressTableLookups?.length ||
      message.staticAccounts[0] !== sponsor ||
      message.header.numSignerAccounts !== 2
    )
      return refuse("shape");
    const { staticAccounts: keys, instructions } = message;
    const owner = keys[1];
    const sig = transaction.signatures[owner];
    if (
      !sig ||
      owner === sponsor ||
      transaction.signatures[sponsor] !== null ||
      !(await verifySignature(await getPublicKeyFromAddress(owner), sig, transaction.messageBytes))
    )
      return refuse("signature");
    const expected: Instruction[] = [];
    const tags = new Set<number>();
    let i = 0;
    while (keys[instructions[i].programAddressIndex] === compute) {
      const data = instructions[i++].data;
      if (!data || tags.has(data[0])) return refuse("budget");
      tags.add(data[0]);
      if (data[0] === 2 && data.length === 5) {
        const units = getU32Decoder().decode(data, 1);
        if (!units || units > 400000) return refuse("budget");
      } else if (data[0] !== 3 || data.length !== 9 || getU64Decoder().decode(data, 1) > 1000n)
        return refuse("budget");
      expected.push({ programAddress: compute, data });
    }
    const signer = createNoopSigner(owner);
    let destination: Address | undefined;
    let recipient: Address | undefined;
    let amount: bigint | undefined;
    if (kind === "rejoin") expected.push(await rejoin(c, signer, sponsor));
    else if (kind === "withdraw") {
      if (keys[instructions[i].programAddressIndex] === ASSOCIATED_TOKEN_PROGRAM) {
        recipient = keys[instructions[i++].accountIndices?.[2] ?? -1];
        if (!recipient || recipient === sponsor) return refuse("shape");
        destination = await tokenAccount(recipient, c.mint);
        expected.push(createAta(sponsor, destination, recipient, c.mint));
      }
      const ix = instructions[i];
      destination ??= keys[ix.accountIndices?.[6] ?? -1];
      if (
        !ix.data ||
        !destination ||
        destination === sponsor ||
        destination === c.vault ||
        destination === owner
      )
        return refuse("shape");
      amount = getWithdrawInstructionDataDecoder().decode(ix.data).amount;
      if (!amount) return refuse("shape");
      expected.push(await withdraw(c, signer, destination, amount));
    } else return refuse("shape");
    const hash = blockhash(message.lifetimeToken);
    const canonical = compile(sponsor, hash, expected);
    if (
      getBase64EncodedWireTransaction({
        ...canonical,
        signatures: { ...canonical.signatures, [owner]: sig },
      }) !== base64
    )
      return refuse("shape");
    return {
      ok: true as const,
      transaction,
      owner,
      blockhash: hash,
      destination,
      recipient,
      amount,
    };
  } catch {
    return refuse("shape");
  }
}
export type CheckedSponsored = Extract<Awaited<ReturnType<typeof checkSponsored>>, { ok: true }>;
