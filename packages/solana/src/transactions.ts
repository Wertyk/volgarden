import {
  appendTransactionMessageInstructions,
  type BlockhashLifetimeConstraint,
  createTransactionMessage,
  type Instruction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type TransactionPartialSigner,
} from "@solana/kit";

export function signInstruction(
  payer: TransactionPartialSigner,
  ix: Instruction,
  lifetime: BlockhashLifetimeConstraint,
) {
  return signInstructions(payer, [ix], lifetime);
}

export function signInstructions(
  payer: TransactionPartialSigner,
  instructions: readonly Instruction[],
  lifetime: BlockhashLifetimeConstraint,
) {
  return pipe(
    createTransactionMessage({ version: 0 }),
    (msg) => setTransactionMessageFeePayerSigner(payer, msg),
    (msg) => setTransactionMessageLifetimeUsingBlockhash(lifetime, msg),
    (msg) => appendTransactionMessageInstructions(instructions, msg),
    (msg) => signTransactionMessageWithSigners(msg),
  );
}

export function isDirectRefusal(error: unknown) {
  if (!error || typeof error !== "object" || !("InstructionError" in error)) return false;
  const detail = error.InstructionError;
  return (
    Array.isArray(detail) &&
    (detail[0] === 0 || detail[0] === 0n) &&
    detail[1] === "IncorrectAuthority"
  );
}

export function explorerLink(signature: string, customRpc?: string) {
  const cluster = customRpc ? `custom&customUrl=${encodeURIComponent(customRpc)}` : "devnet";
  return `https://explorer.solana.com/tx/${signature}?cluster=${cluster}`;
}
