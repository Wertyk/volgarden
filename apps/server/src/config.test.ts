import { randomBytes } from "node:crypto";
import {
  getAddressEncoder,
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
  SolanaError,
} from "@solana/kit";
import { GameError } from "@volgarden/application";
import { signerFromBytes } from "@volgarden/solana";
import { expect, it } from "vitest";
import { compose } from "./composition";
import { deriveBot, loadConfig } from "./config";
import { reason } from "./log";

export async function environment() {
  const seed = randomBytes(32);
  const admin = await signerFromBytes(seed);
  return {
    ADMIN_KEY: JSON.stringify([...seed, ...getAddressEncoder().encode(admin.address)]),
    SPONSOR_KEY: randomBytes(32).toString("base64"),
    BOT_SEED: randomBytes(32).toString("base64"),
    MARKET_ADMIN: String(admin.address),
    FEED: "ENYwebBThHzmzwPLAQvCucUTsjyfBSZdD9ViXksS4jPu",
  };
}
it("accepts CLI arrays and canonical base64, derives separate stable identities", async () => {
  const config = await loadConfig(await environment());
  expect(config.port).toBe(8080);
  expect(config.limits).toMatchObject({ day: 150, hour: 60 });
  const owner = async (name: string, i: number) =>
    (await deriveBot(config.botSeed, name, i)).address;
  const first = await owner("Breeze", 0);
  expect(first).toBe(await owner("Breeze", 0));
  expect(new Set([first, await owner("Breeze", 1), await owner("Momentum", 0)]).size).toBe(3);
});
it("reports only field names for invalid secrets, addresses, RPC origins and limits", async () => {
  const env = await environment();
  for (const [name, value] of Object.entries({
    PORT: "0",
    ADMIN_KEY: "[1,-1,2]",
    BOT_SEED: "invalid",
    SPONSOR_KEY: `${env.SPONSOR_KEY}!`,
    MARKET_ADMIN: env.FEED,
    FEED: "invalid",
    BASE_RPC: "https://user:password@example.org",
    ER_WS: "http://example.org",
    ER_RPC: "bad",
    JOIN_PER_HOUR: "0",
    SPONSOR_FLOOR_LAMPORTS: "1.2",
  })) {
    const result = await loadConfig({ ...env, [name]: value }).catch((e: Error) => e.message);
    expect(result).toBe(`Invalid ${name}`);
  }
  await expect(loadConfig({ ...env, BOT_SEED: env.SPONSOR_KEY })).rejects.toThrow("BOT_SEED");
  await expect(loadConfig({})).rejects.toThrow("SPONSOR_KEY");
});

it("keeps all three secrets out of public configuration, response headers, errors and logs", async () => {
  const env = await environment();
  const output: unknown[] = [];
  const service = await compose(env, (event) => output.push(event), ":memory:");
  const res = await service.app.request("/api/config");
  const data = await res.text();
  expect(JSON.parse(data).botsReady).toBe(false);
  const bots = JSON.parse(data).bots as { owner: string }[];
  expect(new Set(bots.map((b) => b.owner)).size).toBe(4);
  const invalid = await service.app.request("/api/join", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ owner: env.ADMIN_KEY }),
  });
  expect(invalid.status).toBe(400);
  const secret = `${env.SPONSOR_KEY}\n${env.ADMIN_KEY} ${env.BOT_SEED}`;
  const reasons = [
    new GameError("Slippage"),
    new GameError(secret),
    new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, {
      statusCode: 429,
      message: secret,
      headers: new Headers({ "x-secret": env.BOT_SEED }),
    }),
    Object.assign(Error(secret), { context: { __code: -32005, __serverMessage: secret } }),
    new DOMException(secret, "TimeoutError"),
    Error("Transaction timed out"),
    Object.assign(new RangeError(secret), { name: secret, code: secret, status: secret }),
    { name: secret, code: secret, message: secret, stack: secret },
    secret,
  ].map(reason);
  expect(reasons).toEqual([
    "Slippage",
    "unexpected_GameError",
    "http_429",
    "rpc_-32005",
    "timeout",
    "timeout",
    "unexpected_RangeError",
    "unexpected_NonError",
    "unexpected_NonError",
  ]);
  output.push(...reasons);
  const exposed = JSON.stringify([
    data,
    [...res.headers],
    await invalid.text(),
    [...invalid.headers],
    output,
  ]);
  expect(
    [env.SPONSOR_KEY, env.ADMIN_KEY, env.BOT_SEED].some((secret) => exposed.includes(secret)),
  ).toBe(false);
  await service.stop();
  service.dispose();
});

it("defaults to SOL/USD and independent exit quotas", async () => {
  const { config, limits } = await loadConfig({ ...(await environment()), FEED: undefined });
  expect(config.feed).toEqual("ENYwebBThHzmzwPLAQvCucUTsjyfBSZdD9ViXksS4jPu");
  for (const quota of [limits.withdraw, limits.rejoin])
    expect(quota).toEqual({ ip: 20, hour: 120, day: 400 });
});
