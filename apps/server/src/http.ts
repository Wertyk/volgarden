import { existsSync } from "node:fs";
import { isIP } from "node:net";
import type { HttpBindings } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { type Address, address, isAddress, isOffCurveAddress } from "@solana/kit";
import { type GardenConfig, readFallback, type SponsoredKind } from "@volgarden/solana";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { secureHeaders } from "hono/secure-headers";
import { parseAccept } from "hono/utils/accept";
import { z } from "zod";
import { Refused } from "./cosign";
import type { Live } from "./live";
import { failure, type Log } from "./log";
import { JoinPending, Limited, LowSponsorBalance } from "./sponsor";

interface Dependencies {
  config: GardenConfig;
  sponsor: Address;
  live: Live;
  capacity(ip: string): Promise<boolean>;
  join(owner: Address, ip: string): Promise<string | null>;
  relay(kind: SponsoredKind, packet: string, ip: string): Promise<string>;
  health(): Promise<{
    crankAgeSeconds: number | null;
    crankAgeSlots: string | null;
    sponsorLamports: string | null;
  }>;
  fly: boolean;
  root: string;
  log: Log;
  seasonId(): bigint | undefined;
}
export function clientIp(fly: boolean, remote?: string, forwarded?: string) {
  const ip = fly && forwarded && isIP(forwarded) ? forwarded : remote;
  if (!ip || !isIP(ip)) return "unknown";
  if (isIP(ip) === 4) return ip;
  // URL canonicalizes embedded IPv4 and hex groups. Expand :: before taking the prefix.
  const address = new URL(`http://[${ip.split("%")[0]}]`).hostname.slice(1, -1);
  const [left, right] = address.split("::");
  const head = left ? left.split(":") : [];
  const tail = right ? right.split(":") : [];
  const groups = [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail];
  if (groups.slice(0, 6).join(":") === "0:0:0:0:0:ffff") {
    const [hi, lo] = groups.slice(6).map((part) => Number.parseInt(part, 16));
    return [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
  }
  return `${groups.slice(0, 4).join(":")}::/64`;
}
const joinBody = z.strictObject({
  owner: z
    .string()
    .max(44)
    .refine(isAddress)
    .transform((s) => address(s))
    .refine((a) => !isOffCurveAddress(a)),
});
const packetBody = z.strictObject({ transaction: z.string().min(1).max(1644) });
export function http(d: Dependencies) {
  const app = new Hono<{
    Bindings: HttpBindings;
    Variables: { action: "join" | SponsoredKind; season: bigint | undefined };
  }>();
  const { admin, baseRpc, baseWs, rollupRpc, rollupWs, program, feed, mint, market } = d.config;
  const origins = [baseRpc, baseWs, rollupRpc, rollupWs].map((u) => new URL(u).origin);
  const fallback = readFallback(baseRpc);
  if (fallback) origins.push(new URL(fallback).origin);
  app.use(
    "*",
    secureHeaders({
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        imgSrc: ["'self'", "data:"],
        connectSrc: ["'self'", ...new Set(origins)],
        frameAncestors: ["'none'"],
        baseUri: ["'none'"],
        objectSrc: ["'none'"],
        formAction: ["'none'"],
      },
    }),
  );
  app.use("*", async (c, next) => {
    c.set("season", d.seasonId());
    c.header("Cache-Control", "no-store");
    const origin = c.req.header("origin");
    const expected = new URL(c.req.url);
    if (d.fly) expected.protocol = "https:";
    const site = c.req.header("sec-fetch-site");
    const external = site === "cross-site" || site === "same-site";
    if ((origin && origin !== expected.origin) || (external && c.req.path.startsWith("/api/")))
      return c.json({ error: "origin" }, 403);
    await next();
  });
  app.use("*", bodyLimit({ maxSize: 4096, onError: (c) => c.json({ error: "size" }, 413) }));
  app.onError((error, c) => {
    if (error instanceof Limited) {
      c.header("Retry-After", String(error.retryAfterSeconds));
      return c.json({ error: "limit", retryAfterSeconds: error.retryAfterSeconds }, 429);
    }
    if (error instanceof JoinPending) {
      c.header("Retry-After", String(error.retryAfterSeconds));
      return c.json({ error: "pending", retryAfterSeconds: error.retryAfterSeconds }, 409);
    }
    if (error instanceof Refused)
      return c.json({ error: error.message === "destination" ? "destination" : "invalid" }, 400);
    if (error instanceof LowSponsorBalance) return c.json({ error: "sponsor" }, 503);
    d.log(failure("request_failed", c.var.action ?? "request", c.var.season, error));
    return c.json({ error: "network" }, 503);
  });
  app.get("/api/capacity", async (c) => {
    const ip = clientIp(
      d.fly,
      c.env?.incoming?.socket.remoteAddress,
      c.req.header("fly-client-ip"),
    );
    return c.json({ withdraw: await d.capacity(ip) });
  });
  app.get("/healthz", async (c) => c.json(await d.health()));
  app.get("/api/config", (c) =>
    c.json({
      admin,
      baseRpc,
      baseWs,
      rollupRpc,
      rollupWs,
      program,
      feed,
      mint,
      market,
      sponsor: d.sponsor,
      bots: d.live.bots(),
      botsReady: d.live.botsReady(),
    }),
  );
  app.get("/api/live", (c) =>
    c.req.method === "HEAD" ? c.body(null, 405) : d.live.open(c.req.raw.signal),
  );
  for (const kind of ["join", "withdraw", "rejoin"] as const) {
    app.post(`/api/${kind}`, async (c) => {
      c.set("action", kind);
      if (c.req.header("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json")
        return c.json({ error: "invalid" }, 415);
      const payload = await c.req.json().catch(() => null);
      const ip = clientIp(
        d.fly,
        c.env?.incoming?.socket.remoteAddress,
        c.req.header("fly-client-ip"),
      );
      if (kind === "join") {
        const body = joinBody.safeParse(payload);
        if (!body.success) return c.json({ error: "invalid" }, 400);
        return c.json({ signature: await d.join(body.data.owner, ip) });
      }
      const body = packetBody.safeParse(payload);
      if (!body.success) return c.json({ error: "invalid" }, 400);
      const signature = await d.relay(kind, body.data.transaction, ip);
      d.log({
        event: "transaction_confirmed",
        action: kind,
        season_id: c.var.season?.toString() ?? null,
        signature,
      });
      return c.json({ signature });
    });
  }
  app.all("/api/*", (c) => c.notFound());
  if (existsSync(d.root)) {
    const root = d.root;
    app.get("*", async (c, next) => {
      // serveStatic handles sidecars and MIME types but only accepts bare codings.
      const accepted = parseAccept(c.req.header("accept-encoding") ?? "");
      const weight = (name: string) => accepted.find((a) => a.type.toLowerCase() === name)?.q;
      const wildcard = weight("*");
      const br = weight("br") ?? wildcard ?? 0;
      const gzip = weight("gzip") ?? wildcard ?? 0;
      const identity = weight("identity") ?? (wildcard === 0 ? 0 : undefined);
      const best = Math.max(br, gzip);
      const encoding = !best || best < (identity ?? 0) ? "" : br >= gzip ? "br" : "gzip";
      c.req.raw.headers.set("accept-encoding", encoding);
      await next();
      c.header("Vary", "Accept-Encoding");
      if (identity === 0 && c.res.ok && !c.res.headers.has("content-encoding")) {
        await c.res.body?.cancel();
        c.header("Content-Length", undefined);
        c.res = c.body(null, 406);
      }
    });
    app.get(
      "*",
      serveStatic({
        root,
        precompressed: true,
        onFound: (path, c) => {
          c.header(
            "Cache-Control",
            /\/assets\/[^/]+-[\w-]{8,}\.\w+(?:\.(?:gz|br))?$/.test(path)
              ? "public, max-age=31536000, immutable"
              : "no-cache",
          );
        },
      }),
    );
    app.get(
      "*",
      async (c, next) => {
        if (c.req.path.startsWith("/assets/") || c.req.path.includes(".")) return c.notFound();
        c.header("Cache-Control", "no-cache");
        await next();
      },
      serveStatic({ root, path: "index.html", precompressed: true }),
    );
  }
  return app;
}
