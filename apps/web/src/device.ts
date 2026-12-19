import { address, generateKeyPairSigner, getBase58Decoder } from "@solana/kit";
import { GameError } from "@volgarden/application";
import {
  type GardenConfig,
  type GardenRpc,
  getWithdrawInstructionDataEncoder,
  tokenAccount,
} from "@volgarden/solana";
import { RetryNotice, type WithdrawalState } from "./session";

// A reload can leave only the owner's signature (the sponsor is the fee payer).
// Older journals have neither. Match the actual withdrawal instruction then.
export async function findPayment(
  base: GardenRpc,
  config: GardenConfig,
  state: WithdrawalState,
  storage?: Pick<Storage, "getItem" | "setItem">,
) {
  // Keep the recovered link across reloads without rewriting the active
  // journal. The return or even another withdrawal may already be underway.
  const key = `volgarden:receipt:${config.market}:${state.owner}`;
  const prefix = `${encodeURIComponent(state.id)}:`;
  const cached = storage?.getItem(key);
  if (cached?.startsWith(prefix)) return cached.slice(prefix.length);
  const player = await config.player(address(state.owner));
  const signer = state.payment?.split(":")[2];
  const ata = await tokenAccount(address(state.destination), config.mint);
  const payment = getBase58Decoder().decode(
    getWithdrawInstructionDataEncoder().encode({ amount: state.amount }),
  );
  const options = { abortSignal: AbortSignal.timeout(10000) };
  const rows = await base
    .getSignaturesForAddress(player, { commitment: "confirmed", limit: 8 })
    .send(options);
  for (const row of rows) {
    if (row.err) continue;
    const tx = await base
      .getTransaction(row.signature, {
        commitment: "confirmed",
        encoding: "json",
        maxSupportedTransactionVersion: 1,
      })
      .send(options);
    if (!tx?.meta || tx.meta.err) continue;
    if (signer && tx.transaction.signatures[1] !== signer) continue;
    const { accountKeys: keys, instructions } = tx.transaction.message;
    for (const ix of instructions) {
      if (keys[ix.programIdIndex] !== config.program || ix.data !== payment) continue;
      const [owner, market, account, , , , target] = ix.accounts;
      if (
        keys[owner] === state.owner &&
        keys[market] === config.market &&
        keys[account] === player &&
        (keys[target] === state.destination || keys[target] === ata)
      ) {
        try {
          storage?.setItem(key, prefix + row.signature);
        } catch {
          // A full cache must not hide a confirmed transaction.
        }
        return row.signature;
      }
    }
  }
}

// Store a structured clone of the non-extractable CryptoKeyPair. Two tabs racing
// to join must observe the same key, so check and insert in one transaction.
export async function keyFor(market: string, create: boolean | { replace: string }) {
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
      let active: CryptoKeyPair | undefined;
      req.onsuccess = () => {
        active = req.result ?? candidate;
        if (!req.result && candidate) store.add(candidate, market);
        if (req.result && typeof create === "object") {
          // Keep the old key under its owner, alongside its separate cash
          // journal. A second tab replacing the same owner reuses the winner.
          const archive = [market, create.replace];
          const prior = store.getKey(archive);
          prior.onsuccess = () => {
            if (prior.result) return;
            store.add(req.result, archive);
            store.put(candidate, market);
            active = candidate;
          };
        }
      };
      tx.oncomplete = () => resolve(active);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

type Action = "join" | "withdraw" | "rejoin";
interface Reply {
  signature?: string | null;
  withdraw?: boolean;
  error?: string;
  retryAfterSeconds?: number;
}

async function request(kind: Action | "capacity", init: RequestInit) {
  let res: Response;
  let reply: Reply;
  try {
    res = await fetch(`/api/${kind}`, init);
    reply = await res.json();
    if (!reply || typeof reply !== "object") throw Error();
  } catch {
    throw new RetryNotice("network", 5);
  }
  if (res.ok) return reply;
  const seconds = reply.retryAfterSeconds ?? Number(res.headers.get("Retry-After"));
  const delay = Number.isSafeInteger(seconds) && seconds > 0 ? seconds : undefined;
  switch (reply.error) {
    case "destination":
      throw new GameError("destination", "Enter a wallet address or an active DEW token account.");
    case "invalid":
      throw new GameError("invalid", "The request is invalid. Check the details and try again.");
    case "limit": {
      const action = kind === "join" ? "Join" : kind === "rejoin" ? "Return" : "Withdrawal";
      throw new GameError(
        "limit",
        `${action} limit reached. Try again in ${delay ?? 60} ${delay === 1 ? "second" : "seconds"}.`,
      );
    }
    case "sponsor":
      throw new GameError("sponsor", "The sponsor is out of SOL. Try again later.");
    case "pending":
      throw new RetryNotice("pending", delay ?? 2);
    default:
      throw new RetryNotice("network", delay ?? 5);
  }
}

export async function checkCapacity() {
  const reply = await request("capacity", {
    method: "GET",
    cache: "no-store",
    signal: AbortSignal.timeout(8000),
  });
  if (reply.withdraw === false)
    throw new GameError("capacity", "Withdrawals are unavailable right now. You can keep playing.");
  if (reply.withdraw !== true) throw new RetryNotice("network", 5);
}

export async function post(kind: Action, body: { owner: string } | { transaction: string }) {
  const { signature } = await request(kind, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(55000),
  });
  if (typeof signature === "string" && signature) return signature;
  if (kind === "join" && signature === null) return null;
  throw new RetryNotice("network", 5);
}
