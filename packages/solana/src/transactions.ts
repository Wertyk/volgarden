import {
  appendTransactionMessageInstruction,
  type BlockhashLifetimeConstraint,
  createTransactionMessage,
  type Instruction,
  type KeyPairSigner,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from "@solana/kit";

export function signInstruction(
  payer: KeyPairSigner,
  ix: Instruction,
  lifetime: BlockhashLifetimeConstraint,
) {
  return pipe(
    createTransactionMessage({ version: 0 }),
    (msg) => setTransactionMessageFeePayerSigner(payer, msg),
    (msg) => setTransactionMessageLifetimeUsingBlockhash(lifetime, msg),
    (msg) => appendTransactionMessageInstruction(ix, msg),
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
