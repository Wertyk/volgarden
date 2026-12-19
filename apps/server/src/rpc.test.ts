import type { Base64EncodedWireTransaction } from "@solana/kit";
import { createClients, createConfig, WIF } from "@volgarden/solana";
import { afterEach, expect, it, vi } from "vitest";

const primary = "https://rpc.magicblock.app/devnet";
const fallback = "https://api.devnet.solana.com";
const config = await createConfig({ admin: WIF });
const success = () =>
  Response.json({ jsonrpc: "2.0", id: "1", result: { context: { slot: 1 }, value: 123 } });
const busy = (after = "0") =>
  new Response(null, { status: 429, headers: { "Retry-After": after } });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each(["1", "Thu, 01 Jan 1970 00:00:01 GMT"])(
  "honors Retry-After %s and preserves Kit decoding",
  async (after) => {
    vi.useFakeTimers({ now: 0 });
    const fetch = vi.fn().mockResolvedValueOnce(busy(after)).mockImplementation(success);
    vi.stubGlobal("fetch", fetch);
    const read = createClients(config).base.getBalance(WIF).send();
    await vi.advanceTimersByTimeAsync(999);
    expect(fetch).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(500);
    expect((await read).value).toBe(123n);
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([primary, primary]);
  },
);

it("bounds 429 retries and falls back on the public devnet for reads", async () => {
  vi.useFakeTimers();
  const fetch = vi.fn((url: string) => (String(url) === fallback ? success() : busy()));
  vi.stubGlobal("fetch", fetch);
  const read = createClients(config).base.getBalance(WIF).send();
  await vi.advanceTimersByTimeAsync(2000);
  expect((await read).value).toBe(123n);
  expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
    primary,
    primary,
    primary,
    fallback,
  ]);
});

it("does not replay writes, rollup requests or aborted reads", async () => {
  vi.useFakeTimers();
  const fetch = vi.fn(() => busy("10"));
  vi.stubGlobal("fetch", fetch);
  const { base, rollup } = createClients(config);
  await expect(
    base.sendTransaction("AQ==" as Base64EncodedWireTransaction, { encoding: "base64" }).send(),
  ).rejects.toThrow();
  await expect(rollup.getBalance(WIF).send()).rejects.toThrow();
  const abort = new AbortController();
  const read = base.getBalance(WIF).send({ abortSignal: abort.signal });
  await vi.advanceTimersByTimeAsync(10);
  abort.abort();
  await expect(read).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(30000);
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("falls back on network failure only for the default devnet", async () => {
  const fetch = vi.fn(async (url: string) => {
    if (String(url) === fallback) return success();
    throw new TypeError("disconnected");
  });
  vi.stubGlobal("fetch", fetch);
  expect((await createClients(config).base.getBalance(WIF).send()).value).toBe(123n);
  const custom = createClients({ ...config, baseRpc: "http://localhost:8899" });
  await expect(custom.base.getBalance(WIF).send()).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("retries a throttled public fallback when the primary is unavailable", async () => {
  vi.useFakeTimers();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(busy())
    .mockImplementation(success);
  vi.stubGlobal("fetch", fetch);
  const read = createClients(config).base.getBalance(WIF).send();
  await vi.advanceTimersByTimeAsync(500);
  expect((await read).value).toBe(123n);
  expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([primary, fallback, fallback]);
});
