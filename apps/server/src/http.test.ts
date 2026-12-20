import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  brotliCompressSync,
  brotliDecompressSync,
  constants,
  gunzipSync,
  gzipSync,
} from "node:zlib";
import { generateKeyPairSigner } from "@solana/kit";
import { createConfig } from "@volgarden/solana";
import { afterAll, expect, it, vi } from "vitest";
import { Refused } from "./cosign";
import { clientIp, http } from "./http";
import { Live } from "./live";
import { Duplicate, JoinPending, Limited, LowSponsorBalance } from "./sponsor";

const root = mkdtempSync(join(tmpdir(), "garden-"));
mkdirSync(join(root, "assets"));
writeFileSync(join(root, "index.html"), "shell");
writeFileSync(join(root, "assets/index-Abcd_123.js"), "script");
afterAll(() => rmSync(root, { recursive: true, force: true }));
const admin = (await generateKeyPairSigner()).address;
const config = await createConfig({ admin });
function fake(site = root) {
  const visitors = vi.fn();
  const bots = [{ name: "Breeze", owner: admin }];
  const live = new Live(visitors, () => bots);
  const join = vi.fn(async () => null);
  const relay = vi.fn(async () => "sig");
  const log = vi.fn();
  const app = http({
    config,
    capacity: async () => true,
    sponsor: admin,
    live,
    join,
    relay,
    root: site,
    log,
    seasonId: () => 9007199254740993n,
    fly: false,
    health: async () => ({ crankAgeSeconds: 4, crankAgeSlots: "10", sponsorLamports: "1024" }),
  });
  const post = (path: string, data: unknown, headers = {}) =>
    app.request(path, {
      method: "POST",
      body: JSON.stringify(data),
      headers: { "Content-Type": "application/json", ...headers },
    });
  return { app, log, join, relay, visitors, live, bots, post };
}
it("exposes only the public contract and pins CSP to the network", async () => {
  const { app, bots } = fake();
  const res = await app.request("/api/config");
  const { admin, baseRpc, rollupRpc, baseWs, rollupWs, program, feed, mint, market } = config;
  expect(await res.json()).toEqual({
    admin,
    baseRpc,
    rollupRpc,
    baseWs,
    rollupWs,
    program,
    feed,
    mint,
    market,
    sponsor: admin,
    bots,
    botsReady: true,
  });
  expect(baseRpc).toBe("https://rpc.magicblock.app/devnet");
  expect(res.headers.get("content-security-policy")).toContain("img-src 'self' data:");
  expect(res.headers.get("content-security-policy")).toContain(
    "connect-src 'self' https://rpc.magicblock.app wss://rpc.magicblock.app https://devnet-eu.magicblock.app wss://devnet-eu.magicblock.app https://api.devnet.solana.com",
  );
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(await (await app.request("/healthz")).json()).toEqual({
    crankAgeSeconds: 4,
    crankAgeSlots: "10",
    sponsorLamports: "1024",
  });
});
it("serves immutable assets and revalidates the shell without masking API and asset errors", async () => {
  const { app } = fake();
  expect(
    (
      await app.request("/", {
        headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" },
      })
    ).status,
  ).toBe(200);
  const asset = await app.request("/assets/index-Abcd_123.js");
  expect(asset.headers.get("cache-control")).toContain("immutable");
  expect(await asset.text()).toBe("script");
  for (const path of ["/", "/proof", "/game/1"]) {
    const res = await app.request(path);
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(await res.text()).toBe("shell");
  }
  for (const path of ["/api/bad", "/assets/missing.js", "/season.json"])
    expect((await app.request(path)).status).toBe(404);
});
it("negotiates static encodings, MIME types, cache headers and replay size", async () => {
  const site = mkdtempSync(join(tmpdir(), "garden-site-"));
  try {
    mkdirSync(join(site, "assets"));
    const shell = Buffer.from("<html/>");
    const recording = readFileSync(new URL("../../web/public/season.json", import.meta.url));
    const files = [
      ["/index.html", "text/html", shell],
      ["/season.json", "application/json", recording],
      ["/assets/index-Abcd_123.js", "javascript", Buffer.from("let x")],
      ["/assets/main-Abcd_123.css", "text/css", Buffer.from("body{}")],
      ["/assets/icon-Abcd_123.svg", "image/svg+xml", Buffer.from("<svg/>")],
    ] as const;
    for (const [name, , raw] of files) {
      const file = join(site, name);
      writeFileSync(file, raw);
      writeFileSync(
        `${file}.br`,
        brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } }),
      );
      writeFileSync(`${file}.gz`, gzipSync(raw));
    }
    const { app } = fake(site);
    for (const [path, mime, raw] of [...files, ["/proof", "text/html", shell] as const]) {
      for (const [accept, encoding] of [
        ["gzip, br", "br"],
        ["br;q=0.1, GZip;q=0.9", "gzip"],
        ["br;q=0, *", "gzip"],
        ["gzip;q=0, br;q=0", null],
        ["identity", null],
        ["identity;q=1, br;q=0.1", null],
        ["", null],
      ] as const) {
        const res = await app.request(path, { headers: { "Accept-Encoding": accept } });
        expect(res.headers.get("content-encoding")).toBe(encoding);
        expect(res.headers.get("vary")).toBe("Accept-Encoding");
        expect(res.headers.get("content-type")).toContain(mime);
        expect(res.headers.get("cache-control")).toContain(
          path.startsWith("/assets") ? "immutable" : "no-cache",
        );
        const bytes = Buffer.from(await res.arrayBuffer());
        expect(Number(res.headers.get("content-length"))).toBe(bytes.length);
        if (path === "/season.json" && encoding) expect(bytes.length).toBeLessThan(400000);
        const decoded =
          encoding === "br"
            ? brotliDecompressSync(bytes)
            : encoding === "gzip"
              ? gunzipSync(bytes)
              : bytes;
        expect(decoded.equals(raw)).toBe(true);
      }
    }
    const head = await app.request("/", { method: "HEAD", headers: { "Accept-Encoding": "gzip" } });
    expect(head.headers.get("content-encoding")).toBe("gzip");
    expect(head.headers.get("content-type")).toContain("text/html");
    expect(await head.text()).toBe("");
    const plainOnly = await fake().app.request("/", {
      headers: { "Accept-Encoding": "br, identity;q=0" },
    });
    expect(plainOnly.status).toBe(406);
    const refused = await app.request("/season.json", { headers: { "Accept-Encoding": "*;q=0" } });
    expect(refused.status).toBe(406);
  } finally {
    rmSync(site, { recursive: true, force: true });
  }
});
it("rejects cross-origin calls, malformed JSON, extra keys and oversized bodies before sponsorship", async () => {
  const { app, join, post } = fake();
  expect(
    (await app.request("/api/live", { headers: { "sec-fetch-site": "same-site" } })).status,
  ).toBe(403);
  expect((await app.request("/api/live", { method: "HEAD" })).status).toBe(405);
  const cross = await post("/api/join", { owner: admin }, { origin: "https://elsewhere.test" });
  expect(cross.status).toBe(403);
  expect(cross.headers.has("access-control-allow-origin")).toBe(false);
  expect((await post("/api/join", { owner: "x".repeat(4096) })).status).toBe(413);
  expect(
    (
      await app.request("/api/join", {
        method: "POST",
        body: "{",
        headers: { "content-type": "application/json" },
      })
    ).status,
  ).toBe(400);
  expect((await post("/api/join", { owner: admin, extra: 1 })).status).toBe(400);
  expect((await post("/api/join", { owner: "bad" })).status).toBe(400);
  expect(join).not.toHaveBeenCalled();
  expect(clientIp(false, "127.0.0.1", "1.2.3.4")).toBe("127.0.0.1");
  expect(clientIp(true, "127.0.0.1", "1.2.3.4")).toBe("1.2.3.4");
});
it("groups IPv6 by /64 and shares a bucket between IPv4 and both mapped spellings", () => {
  const bucket = clientIp(false, "2001:0db8:0:1:0:0:1:2");
  expect(clientIp(true, "127.0.0.1", "2001:db8:0:1::ffff")).toBe(bucket);
  expect(clientIp(false, "2001:db8:0:2::1")).not.toBe(bucket);
  expect(clientIp(false, "2001:db8::1")).toBe(clientIp(false, "2001:db8:0:0:abcd::1"));
  expect(clientIp(false, "::1")).toBe(clientIp(false, "::2"));
  expect(clientIp(false, "::ffff:192.0.2.4")).toBe("192.0.2.4");
  expect(clientIp(true, undefined, "0:0:0:0:0:FFFF:c000:0204")).toBe("192.0.2.4");
  expect(clientIp(false, "::ffff:192.0.2.5")).not.toBe("192.0.2.4");
  expect(clientIp(false, "::192.0.2.4")).not.toBe("192.0.2.4");
});
it("maps refusals and never echoes request bodies, secrets, IPs or RPC errors", async () => {
  const { log, join, relay, post } = fake();
  expect(await (await post("/api/join", { owner: admin })).json()).toEqual({ signature: null });
  join.mockRejectedValueOnce(new Limited(123));
  const limited = await post("/api/join", { owner: admin });
  expect(limited.status).toBe(429);
  expect(await limited.json()).toEqual({ error: "limit", retryAfterSeconds: 123 });
  const secret = crypto.randomUUID();
  const failure = new TypeError(`${secret} 192.0.2.4 ${admin}`);
  failure.name = secret;
  join.mockRejectedValueOnce(failure);
  const failed = await post("/api/join", { owner: admin }, { "fly-client-ip": "192.0.2.4" });
  expect(failed.status).toBe(503);
  expect(await failed.json()).toEqual({ error: "network" });
  expect(log).toHaveBeenCalledWith({
    event: "request_failed",
    action: "join",
    season_id: "9007199254740993",
    reason: "unexpected_TypeError",
  });
  relay.mockRejectedValueOnce(Object.assign(Error(secret), { status: 502 }));
  expect((await post("/api/withdraw", { transaction: secret })).status).toBe(503);
  expect(log).toHaveBeenCalledWith({
    event: "request_failed",
    action: "withdraw",
    season_id: "9007199254740993",
    reason: "http_502",
  });
  relay.mockRejectedValueOnce(new Refused(secret));
  const refused = await post("/api/withdraw", { transaction: secret });
  expect(refused.status).toBe(400);
  expect(await (await post("/api/rejoin", { transaction: "packet" })).json()).toEqual({
    signature: "sig",
  });
  const output = JSON.stringify([
    log.mock.calls,
    [...failed.headers],
    [...refused.headers],
    await refused.text(),
  ]);
  expect([secret, "192.0.2.4", admin].some((value) => output.includes(value))).toBe(false);
});
it("counts open streams, emits bot updates and a 15 second heartbeat, closes on disconnect and shutdown", async () => {
  vi.useFakeTimers();
  try {
    const { app, visitors, live } = fake();
    const controller = new AbortController();
    const res = await app.request("/api/live", { signal: controller.signal });
    const reader = res.body?.getReader();
    const read = async () => new TextDecoder().decode((await reader?.read())?.value);
    expect(await read()).toContain("event: visitors");
    expect(await read()).toContain("event: bots");
    expect(await read()).toContain("event: botsReady\ndata: true");
    live.changed();
    expect(await read()).toContain("Breeze");
    expect(await read()).toContain("event: botsReady\ndata: true");
    await vi.advanceTimersByTimeAsync(15000);
    expect(await read()).toContain("heartbeat");
    const other = await app.request("/api/live");
    controller.abort();
    await other.body?.cancel();
    expect(visitors.mock.calls.flat()).toEqual([1, 2, 1, 0]);
    await app.request("/api/live");
    live.close();
    expect(visitors).toHaveBeenLastCalledWith(0);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("reports withdrawal capacity, temporary conflicts and definite refusals separately", async () => {
  const { app, join, relay, post } = fake();
  expect(await (await app.request("/api/capacity")).json()).toEqual({ withdraw: true });
  for (const error of [new JoinPending(), new Duplicate()]) {
    join.mockRejectedValueOnce(error);
    const r = await post("/api/join", { owner: admin });
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: "pending", retryAfterSeconds: expect.any(Number) });
  }
  for (const [failure, error] of [
    [new LowSponsorBalance(), "sponsor"],
    [new Refused("destination"), "destination"],
    [new Refused("shape"), "invalid"],
    [Error("offline"), "network"],
  ] as const) {
    relay.mockRejectedValueOnce(failure);
    expect(await (await post("/api/withdraw", { transaction: "test" })).json()).toEqual({ error });
  }
});
