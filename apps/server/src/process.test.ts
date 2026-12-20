import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  address,
  blockhash,
  generateKeyPairSigner,
  getSignatureFromTransaction,
  getTransactionDecoder,
} from "@solana/kit";
import {
  buildWithdraw,
  createConfig,
  getMarketDecoder,
  getMarketEncoder,
  getPlayerEncoder,
  signerFromBytes,
} from "@volgarden/solana";
import { build } from "esbuild";
import { expect, it } from "vitest";
import { player } from "../../../packages/domain/test/fixtures";

it("FINAL-17 excludes the local sponsor database and sidecars from any working directory", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "volgarden-ignore-"));
  try {
    await copyFile(new URL("../../../.gitignore", import.meta.url), join(cwd, ".gitignore"));
    execFileSync("git", ["init", "--quiet"], { cwd });
    const files = [
      "spending.sqlite",
      "spending.sqlite-wal",
      "apps/server/spending.sqlite-shm",
      "data/spending.sqlite-journal",
    ];
    const ignored = execFileSync(
      "git",
      ["-c", "core.excludesFile=/dev/null", "check-ignore", "--no-index", ...files],
      { cwd, encoding: "utf8" },
    );
    expect(ignored.trim().split("\n")).toEqual(files);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

it("runs the bundled server with loopback RPC, drains a live connection and a pending join on SIGTERM", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "volgarden-"));
  const entry = join(cwd, "server.mjs");
  const adminSeed = randomBytes(32);
  const admin = await signerFromBytes(adminSeed);
  const owner = await generateKeyPairSigner();
  const config = await createConfig({ admin: admin.address });
  const account = await config.player(owner.address);
  const bytes = getPlayerEncoder().encode({
    owner: owner.address,
    market: config.market,
    bump: 1,
    padding: new Uint8Array(7),
    state: player,
  });
  const available = createServer();
  const port = await listen(available);
  await new Promise<void>((resolve) => available.close(() => resolve()));
  const incoming = Promise.withResolvers<void>();
  const complete = Promise.withResolvers<void>();
  const sent = new Set<string>();
  const botsReady = Promise.withResolvers<void>();
  const bots = new Set<string>();
  let repair: string | undefined;
  const decoder = getMarketDecoder();
  const market = decoder.decode(new Uint8Array(decoder.fixedSize));
  market.state.seasonId = 7n;
  const failedOwner = (await generateKeyPairSigner()).address;
  const unavailable = await config.player(failedOwner);
  const privateDetails = randomBytes(32).toString("base64");
  const rpc = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const { method, id, params } = JSON.parse(body);
    if (method === "getAccountInfo" && params[0] === unavailable) {
      res.writeHead(503, { "x-private": privateDetails });
      res.end(privateDetails);
      return;
    }
    const context = (value: unknown) => ({ context: { slot: 1 }, value });
    let result: unknown = context(null);
    if (method === "getBalance") result = context(500000000);
    if (method === "getAccountInfo" && params[0] === config.market) {
      const data = getMarketEncoder().encode({
        ...market,
        admin: config.admin,
        feed: config.feed,
        mint: config.mint,
        delegated: 1,
        crank: repair ? config.market : market.crank,
      });
      result = context({
        owner: config.program,
        data: [Buffer.from(data).toString("base64"), "base64"],
        executable: false,
        lamports: 1,
        rentEpoch: 0,
        space: data.length,
      });
    }
    if (method === "getAccountInfo" && params[0] === account)
      result = context({
        owner: config.program,
        data: [Buffer.from(bytes).toString("base64"), "base64"],
        executable: false,
        lamports: 1,
        rentEpoch: 0,
        space: bytes.length,
      });
    if (method === "isBlockhashValid") result = context(true);
    if (method === "getLatestBlockhash")
      result = context({ blockhash: config.market, lastValidBlockHeight: 99 });
    if (method === "sendTransaction") {
      const tx = getTransactionDecoder().decode(Buffer.from(params[0], "base64"));
      const sig = getSignatureFromTransaction(tx);
      sent.add(sig);
      if (admin.address in tx.signatures) repair = sig;
      else if (Object.keys(tx.signatures).length === 1) {
        if (bots.size < 4) bots.add(sig);
        else {
          incoming.resolve();
          await complete.promise;
        }
      }
      result = sig;
    }
    if (method === "getSignatureStatuses")
      result = context([
        sent.has(params[0][0]) ? { confirmationStatus: "confirmed", err: null } : null,
      ]);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  rpc.on("upgrade", (_, socket) => socket.destroy());
  const url = `http://127.0.0.1:${await listen(rpc)}`;
  const env = {
    BASE_RPC: url,
    ER_RPC: url,
    PORT: String(port),
    MARKET_ADMIN: String(config.admin),
    FEED: String(config.feed),
    ADMIN_KEY: adminSeed.toString("base64"),
    SPONSOR_KEY: randomBytes(32).toString("base64"),
    BOT_SEED: randomBytes(32).toString("base64"),
  };
  await build({
    entryPoints: [fileURLToPath(new URL("./main.ts", import.meta.url))],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node26",
    outfile: entry,
  });
  const child = spawn(process.execPath, [entry], { cwd, env });
  const ready = Promise.withResolvers<void>();
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
    if (output.includes('"ready"')) ready.resolve();
    if (output.match(/"bot_joined"/g)?.length === 4) botsReady.resolve();
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });
  const exited = once(child, "exit");
  child.once("exit", () => ready.reject(Error("Startup failed")));
  const base = `http://127.0.0.1:${port}`;
  const signal = AbortSignal.timeout(8000);
  const wait = (action: Promise<void>) =>
    Promise.race([
      action,
      once(signal, "abort").then(() => {
        throw Error("Server timeout");
      }),
    ]);
  const post = (path: string, data: unknown) =>
    fetch(base + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
      signal,
    });
  try {
    await wait(ready.promise);
    const live = await fetch(`${base}/api/live`, { signal });
    expect(live.status).toBe(200);
    await wait(botsReady.promise);
    const health = await fetch(`${base}/healthz`, { signal });
    expect(await health.json()).toMatchObject({ sponsorLamports: "500000000" });
    const cfg = (await (await fetch(`${base}/api/config`, { signal })).json()) as {
      sponsor: string;
    };
    expect(await (await fetch(`${base}/api/capacity`, { signal })).json()).toEqual({
      withdraw: true,
    });
    const transaction = await buildWithdraw(
      config,
      owner,
      address(cfg.sponsor),
      admin.address,
      1n,
      { blockhash: blockhash(config.market), lastValidBlockHeight: 99n },
    );
    const withdraw = await post("/api/withdraw", { transaction });
    expect(withdraw.status).toBe(200);
    const withdrawal = (await withdraw.json()) as { signature: string };
    expect((await post("/api/withdraw", { transaction })).status).toBe(409);
    expect((await post("/api/join", { owner: failedOwner })).status).toBe(503);
    const pending = post("/api/join", { owner: admin.address });
    await wait(incoming.promise);
    const start = Date.now();
    child.kill("SIGTERM");
    complete.resolve();
    const joined = await pending;
    expect(joined.status).toBe(200);
    const { signature } = (await joined.json()) as { signature: string };
    expect(sent.has(signature)).toBe(true);
    expect((await exited)[0]).toBe(0);
    expect(Date.now() - start).toBeLessThan(5000);
    expect(await live.text()).toContain("event: bots");
    expect(sent.size).toBe(7);
    expect(output).toContain('"shutdown"');
    expect(
      [
        env.ADMIN_KEY,
        env.SPONSOR_KEY,
        env.BOT_SEED,
        "127.0.0.1",
        privateDetails,
        transaction,
        admin.address,
        owner.address,
      ].some((s) => output.includes(s)),
    ).toBe(false);
    const entries = output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(entries).toContainEqual(
      expect.objectContaining({
        event: "request_failed",
        action: "join",
        season_id: "7",
        reason: "http_503",
      }),
    );
    expect(entries.filter((e) => e.event === "player_joined")).toEqual([
      expect.objectContaining({ action: "join", season_id: "7", signature }),
    ]);
    expect(entries.filter((e) => e.event === "crank_repaired")).toEqual([
      expect.objectContaining({ action: "repair", season_id: "7", signature: repair }),
    ]);
    expect(entries).toContainEqual(
      expect.objectContaining({
        event: "transaction_confirmed",
        action: "withdraw",
        season_id: "7",
        signature: withdrawal.signature,
      }),
    );
    expect(entries.filter((e) => e.event === "bot_joined")).toEqual(
      [...bots].map((signature) =>
        expect.objectContaining({ action: "join", season_id: "7", signature }),
      ),
    );
  } finally {
    complete.resolve();
    if (child.exitCode === null) child.kill("SIGKILL");
    rpc.closeAllConnections();
    rpc.close();
    await rm(cwd, { recursive: true, force: true });
  }
}, 12000);
