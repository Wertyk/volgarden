import type { DatabaseSync } from "node:sqlite";
import type { BeforeSend, Pending, TxStatus } from "@volgarden/application";
import type { SponsoredKind } from "@volgarden/solana";

export class Limited extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super("limit");
  }
}
export class LowSponsorBalance extends Error {}
export class JoinPending extends Error {
  readonly retryAfterSeconds = 2;
}
export class Duplicate extends JoinPending {
  constructor() {
    super("duplicate");
  }
}

interface SponsorChain {
  exists(owner: string): Promise<boolean>;
  balance(): Promise<bigint>;
  status(tx: Pending): Promise<TxStatus>;
  join(owner: string, save: BeforeSend, kind: "join" | "bot"): Promise<string>;
}
interface Quota {
  ip: number;
  hour: number;
  day: number;
}
export interface Limits extends Quota {
  concurrency: number;
  floor: bigint;
  withdraw?: Quota;
  rejoin?: Quota;
}
type Kind = "join" | "bot" | SponsoredKind;
export type ReserveRelay = (id: string, create: boolean, height: bigint) => Promise<void>;
// Allow for delegation accounts and temporary buffer rent, plus player rent
// on a first join. SPL account creation needs rent in addition to the fee.
const costs = {
  join: 12_000_000n,
  bot: 12_000_000n,
  rejoin: 9_000_000n,
  withdraw: 50_000n,
  create: 3_000_000n,
};
const botLimits = { hour: 6, day: 12, ip: 6 };
export const relayDefaults = { ip: 20, hour: 120, day: 400 };
const hour = 3600000;
const day = 24 * hour;

export class Sponsor {
  private readonly active = new Map<string, Promise<string | null>>();
  private readonly sending = new Set<string>();
  private releases = 0;
  private busy = 0;
  private stopped = false;
  constructor(
    private db: DatabaseSync,
    private chain: SponsorChain,
    private limits: Limits,
    private now = Date.now,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS spending(
 signature TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, client TEXT NOT NULL,
 owner TEXT, height TEXT, reserved INTEGER NOT NULL DEFAULT 0);
 CREATE INDEX IF NOT EXISTS spending_owner ON spending(owner,at);`);
    if (
      !db
        .prepare("PRAGMA table_info(spending)")
        .all()
        .some((row) => row.name === "reserved")
    ) {
      db.exec("ALTER TABLE spending ADD COLUMN reserved INTEGER NOT NULL DEFAULT 0");
      db.prepare("UPDATE spending SET reserved=? WHERE height IS NOT NULL AND at>?").run(
        costs.join,
        this.now() - day,
      );
    }
  }
  stop() {
    this.stopped = true;
  }
  private check(kind: Kind, client: string) {
    const now = this.now();
    this.db.prepare("DELETE FROM spending WHERE at<=? AND reserved=0").run(now - day);
    const rows = this.db
      .prepare("SELECT at,client FROM spending WHERE kind=? AND at>? ORDER BY at")
      .all(kind, now - day);
    const hourly = rows.filter((r) => Number(r.at) > now - hour);
    const limits =
      kind === "bot"
        ? botLimits
        : kind === "join"
          ? this.limits
          : (this.limits[kind] ?? relayDefaults);
    const perIp = hourly.filter((r) => r.client === client);
    const wait = (list: typeof rows, max: number, window: number) =>
      list.length < max ? 0 : Number(list[list.length - max].at) + window - now;
    const delay = Math.max(
      wait(rows, limits.day, day),
      wait(hourly, limits.hour, hour),
      wait(perIp, limits.ip, hour),
    );
    if (delay > 0) throw new Limited(Math.ceil(delay / 1000));
  }
  private release(id: string) {
    this.db.prepare("UPDATE spending SET reserved=0 WHERE signature=?").run(id);
    this.releases++;
  }
  private async reconcile() {
    const rows = this.db.prepare("SELECT signature,height FROM spending WHERE reserved>0").all();
    for (const row of rows) {
      const signature = String(row.signature);
      if (this.sending.has(signature)) continue;
      const status = await this.chain.status({
        signature,
        lastValidBlockHeight: BigInt(String(row.height)),
      });
      if (status !== "pending") this.release(signature);
    }
  }
  private async funded(kind: Kind, client: string, cost: bigint, tx?: Pending, owner?: string) {
    this.check(kind, client);
    await this.reconcile();
    // A confirmation during the RPC can remove a hold before its debit is
    // visible in this read. Repeat the read in that case. No await separates
    // the final balance/quota checks from the single SQLite insert.
    let revision: number;
    let balance: bigint;
    do {
      revision = this.releases;
      balance = await this.chain.balance();
    } while (revision !== this.releases);
    if (this.stopped) throw Error("stopped");
    if (tx && this.db.prepare("SELECT 1 FROM spending WHERE signature=?").get(tx.signature))
      throw new Duplicate();
    this.check(kind, client);
    const sum = this.db.prepare("SELECT COALESCE(SUM(reserved),0) AS total FROM spending");
    sum.setReadBigInts(true);
    const reserved = sum.get()?.total as bigint;
    if (balance < this.limits.floor + reserved + cost) throw new LowSponsorBalance("sponsor");
    if (tx) {
      this.db
        .prepare(
          "INSERT INTO spending(signature,at,kind,client,owner,height,reserved) VALUES(?,?,?,?,?,?,?)",
        )
        .run(
          tx.signature,
          this.now(),
          kind,
          client,
          owner ?? null,
          tx.lastValidBlockHeight.toString(),
          cost,
        );
      this.sending.add(tx.signature);
    }
  }
  private async bounded<T>(run: () => Promise<T>) {
    if (this.stopped) throw Error("stopped");
    if (this.busy >= this.limits.concurrency) throw new Limited(1);
    this.busy++;
    try {
      return await run();
    } finally {
      this.busy--;
    }
  }
  async capacity(client: string) {
    if (this.busy >= this.limits.concurrency) return false;
    try {
      await this.funded("withdraw", client, costs.create + costs.rejoin);
      this.check("rejoin", client);
      return true;
    } catch (error) {
      if (error instanceof LowSponsorBalance || error instanceof Limited) return false;
      throw error;
    }
  }
  join(owner: string, client: string) {
    return this.register("join", owner, client);
  }
  joinBot(owner: string) {
    return this.register("bot", owner, "bot");
  }
  private register(kind: "join" | "bot", owner: string, client: string) {
    const previous = this.active.get(owner);
    if (previous) return previous;
    const task = this.bounded(async () => {
      if (await this.chain.exists(owner)) return null;
      const last = this.db
        .prepare(
          "SELECT signature,height FROM spending WHERE owner=? ORDER BY at DESC,rowid DESC LIMIT 1",
        )
        .get(owner);
      if (last) {
        const state = await this.chain.status({
          signature: String(last.signature),
          lastValidBlockHeight: BigInt(String(last.height)),
        });
        if (state === "pending") throw new JoinPending("pending");
        this.release(String(last.signature));
        if (state === "confirmed" || (await this.chain.exists(owner))) return null;
      }
      await this.funded(kind, client, costs[kind]);
      return this.submit(kind, client, (save) => this.chain.join(owner, save, kind), owner);
    }).finally(() => this.active.delete(owner));
    this.active.set(owner, task);
    return task;
  }
  private async submit(
    kind: Kind,
    client: string,
    send: (save: (tx: Pending, create?: boolean) => Promise<void>) => Promise<string>,
    owner?: string,
  ) {
    let held: string | undefined;
    try {
      const signature = await send(async (tx, create) => {
        await this.funded(kind, client, create ? costs.create : costs[kind], tx, owner);
        held = tx.signature;
      });
      if (signature !== held) throw Error("Unexpected sponsor receipt");
      this.release(signature);
      return signature;
    } finally {
      if (held) this.sending.delete(held);
    }
  }
  relay(
    client: string,
    send: (reserve: ReserveRelay) => Promise<string>,
    kind: SponsoredKind = "withdraw",
  ) {
    return this.bounded(async () => {
      this.check(kind, client);
      return this.submit(kind, client, (save) =>
        send((signature, create, lastValidBlockHeight) =>
          save({ signature, lastValidBlockHeight }, create),
        ),
      );
    });
  }
}
