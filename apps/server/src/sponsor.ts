import type { DatabaseSync } from "node:sqlite";
import type { BeforeSend, Pending, TxStatus } from "@volgarden/application";

export class Limited extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super("limit");
  }
}
class LowSponsorBalance extends Error {}
class JoinPending extends Error {}

interface SponsorChain {
  exists(owner: string): Promise<boolean>;
  balance(): Promise<bigint>;
  status(tx: Pending): Promise<TxStatus>;
  join(owner: string, save: BeforeSend, kind: "join" | "bot"): Promise<string>;
}
export interface Limits {
  ip: number;
  hour: number;
  day: number;
  concurrency: number;
  floor: bigint;
}
type Kind = "join" | "bot" | "relay";
// Four initial residents, with room for retries and replacements.
const botLimits = { hour: 6, day: 12 };
const hour = 3600000;
const day = 24 * hour;

// Only receipts and pseudonymous quota buckets are local. Synchronous reservations
// run on one event loop, after signing but before any bytes go to the RPC.
export class Sponsor {
  private readonly active = new Map<string, Promise<string | null>>();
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
 owner TEXT, height TEXT);
 CREATE INDEX IF NOT EXISTS spending_owner ON spending(owner,at);`);
  }
  stop() {
    this.stopped = true;
  }
  private check(kind: Kind, client: string) {
    const now = this.now();
    this.db.prepare("DELETE FROM spending WHERE at<=?").run(now - day);
    const rows = this.db
      .prepare("SELECT at,client FROM spending WHERE kind=? ORDER BY at")
      .all(kind);
    const hourly = rows.filter((r) => Number(r.at) > now - hour);
    const limits = kind === "bot" ? botLimits : this.limits;
    const perIp = hourly.filter((r) => r.client === client);
    const wait = (list: typeof rows, max: number, window: number) =>
      list.length < max ? 0 : Number(list[list.length - max].at) + window - now;
    const delay = Math.max(
      wait(rows, limits.day, day),
      wait(hourly, limits.hour, hour),
      kind === "bot" ? 0 : wait(perIp, this.limits.ip, hour),
    );
    if (delay > 0) throw new Limited(Math.ceil(delay / 1000));
  }
  private reserve(kind: Kind, client: string, id: string, owner?: string, height?: bigint) {
    if (this.stopped) throw Error("stopped");
    if (this.db.prepare("SELECT 1 FROM spending WHERE signature=?").get(id)) throw new Duplicate();
    this.check(kind, client);
    this.db
      .prepare("INSERT INTO spending VALUES(?,?,?,?,?,?)")
      .run(id, this.now(), kind, client, owner ?? null, height?.toString() ?? null);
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
  private async funded() {
    if ((await this.chain.balance()) < this.limits.floor) throw new LowSponsorBalance("sponsor");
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
        if (state === "confirmed") return null;
        if (state === "pending") throw new JoinPending("pending");
        if (await this.chain.exists(owner)) return null;
      }
      this.check(kind, client);
      await this.funded();
      return this.chain.join(
        owner,
        async (tx) => this.reserve(kind, client, tx.signature, owner, tx.lastValidBlockHeight),
        kind,
      );
    }).finally(() => this.active.delete(owner));
    this.active.set(owner, task);
    return task;
  }
  relay(client: string, send: (reserve: (id: string) => void) => Promise<string>) {
    return this.bounded(async () => {
      this.check("relay", client);
      await this.funded();
      return send((id) => this.reserve("relay", client, id));
    });
  }
}
export class Duplicate extends Error {
  constructor() {
    super("duplicate");
  }
}
