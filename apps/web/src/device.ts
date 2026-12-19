import { generateKeyPairSigner } from "@solana/kit";
import { Notice } from "./session";

// Store a structured clone of the non-extractable CryptoKeyPair. Two tabs racing
// to join must observe the same key, so check and insert in one transaction.
export async function keyFor(market: string, create: boolean) {
  const candidate = create ? (await generateKeyPairSigner(false)).keyPair : undefined;
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open("volgarden", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("devices");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    return await new Promise<CryptoKeyPair | undefined>((resolve, reject) => {
      const tx = db.transaction("devices", create ? "readwrite" : "readonly");
      const store = tx.objectStore("devices");
      const req = store.get(market);
      req.onsuccess = () => {
        if (!req.result && candidate) store.add(candidate, market);
      };
      tx.oncomplete = () => resolve(req.result ?? candidate);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export async function post(
  kind: "join" | "withdraw" | "rejoin",
  body: { owner: string } | { transaction: string },
) {
  const res = await fetch(`/api/${kind}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(55000),
  });
  const reply = await res.json();
  if (res.status === 429)
    throw new Notice(
      (kind === "join" ? "Join" : "Sponsor") +
        " limit reached. Try again in " +
        (reply.retryAfterSeconds ?? 60) +
        " seconds.",
    );
  if (res.status === 503 && reply.error === "sponsor")
    throw new Notice("The sponsor is out of SOL. Try again later.");
  if (
    !res.ok ||
    !(typeof reply.signature === "string" || (kind === "join" && reply.signature === null))
  )
    throw Error("No confirmation");
  return reply.signature as string | null;
}
