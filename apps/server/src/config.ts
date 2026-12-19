import { createHmac } from "node:crypto";
import { address, isAddress } from "@solana/kit";
import { createConfig, signerFromBytes } from "@volgarden/solana";
import { z } from "zod";
import { relayDefaults } from "./sponsor";

export class InvalidConfig extends Error {
  constructor(field: string) {
    super(`Invalid ${field}`);
  }
}
const positive = z
  .string()
  .regex(/^[1-9]\d*$/)
  .transform(Number)
  .pipe(z.int().positive());
const key = z.string().min(1).max(2048);
const pubkey = z
  .string()
  .refine(isAddress)
  .transform((s) => address(s));
const endpoint = (ws = false) =>
  z
    .string()
    .refine((s) => {
      const u = URL.parse(s);
      if (!u?.hostname) return false;
      return (
        (ws ? ["wss:", "ws:"] : ["https:", "http:"]).includes(u.protocol) &&
        !u.username &&
        !u.password &&
        !u.search &&
        !u.hash
      );
    })
    .optional();
const schema = z.object({
  SPONSOR_KEY: key,
  ADMIN_KEY: key,
  BOT_SEED: key,
  MARKET_ADMIN: pubkey,
  FEED: pubkey.optional(),
  BASE_RPC: endpoint(),
  BASE_WS: endpoint(true),
  ER_RPC: endpoint(),
  ER_WS: endpoint(true),
  PORT: positive.pipe(z.number().max(65535)).default(8080),
  JOIN_PER_IP: positive.default(6),
  JOIN_PER_HOUR: positive.default(60),
  JOIN_PER_DAY: positive.default(150),
  WITHDRAW_PER_IP: positive.default(relayDefaults.ip),
  WITHDRAW_PER_HOUR: positive.default(relayDefaults.hour),
  WITHDRAW_PER_DAY: positive.default(relayDefaults.day),
  REJOIN_PER_IP: positive.default(relayDefaults.ip),
  REJOIN_PER_HOUR: positive.default(relayDefaults.hour),
  REJOIN_PER_DAY: positive.default(relayDefaults.day),
  SPONSOR_CONCURRENCY: positive.default(4),
  SPONSOR_FLOOR_LAMPORTS: z
    .string()
    .regex(/^\d{1,20}$/)
    .transform(BigInt)
    .pipe(z.uint64())
    .default(50000000n),
});
async function decode(field: string, value: string) {
  try {
    const raw: unknown = value.trimStart().startsWith("[")
      ? JSON.parse(value)
      : Buffer.from(value, "base64");
    if (Buffer.isBuffer(raw) && (raw.length !== 32 || raw.toString("base64") !== value))
      throw Error();
    const signer = await signerFromBytes(raw);
    return { signer, seed: Buffer.from(raw as number[]).subarray(0, 32) };
  } catch {
    throw new InvalidConfig(field);
  }
}
export async function loadConfig(env: Record<string, string | undefined>) {
  const parsed = schema.safeParse(
    Object.fromEntries(Object.entries(env).filter(([, v]) => v !== "")),
  );
  if (!parsed.success) throw new InvalidConfig(String(parsed.error.issues[0].path[0]));
  const e = parsed.data;
  const sponsor = await decode("SPONSOR_KEY", e.SPONSOR_KEY);
  const admin = await decode("ADMIN_KEY", e.ADMIN_KEY);
  const bots = await decode("BOT_SEED", e.BOT_SEED);
  if (admin.signer.address !== e.MARKET_ADMIN) throw new InvalidConfig("MARKET_ADMIN");
  if (sponsor.signer.address === admin.signer.address) throw new InvalidConfig("SPONSOR_KEY");
  if (bots.seed.equals(admin.seed) || bots.seed.equals(sponsor.seed))
    throw new InvalidConfig("BOT_SEED");
  sponsor.seed.fill(0);
  admin.seed.fill(0);
  const config = await createConfig({
    admin: e.MARKET_ADMIN,
    feed: e.FEED,
    baseRpc: e.BASE_RPC,
    baseWs: e.BASE_WS,
    rollupRpc: e.ER_RPC,
    rollupWs: e.ER_WS,
  });
  return {
    config,
    sponsor: sponsor.signer,
    admin: admin.signer,
    botSeed: bots.seed,
    port: e.PORT,
    fly: !!env.FLY_MACHINE_ID,
    limits: {
      ip: e.JOIN_PER_IP,
      hour: e.JOIN_PER_HOUR,
      day: e.JOIN_PER_DAY,
      withdraw: { ip: e.WITHDRAW_PER_IP, hour: e.WITHDRAW_PER_HOUR, day: e.WITHDRAW_PER_DAY },
      rejoin: { ip: e.REJOIN_PER_IP, hour: e.REJOIN_PER_HOUR, day: e.REJOIN_PER_DAY },
      concurrency: e.SPONSOR_CONCURRENCY,
      floor: e.SPONSOR_FLOOR_LAMPORTS,
    },
  };
}
export async function deriveBot(seed: Uint8Array, name: string, generation: number) {
  const bytes = createHmac("sha256", seed).update(`volgarden/bot/${name}/${generation}`).digest();
  try {
    return await signerFromBytes(bytes);
  } finally {
    bytes.fill(0);
  }
}
