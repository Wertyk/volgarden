import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { expect, it } from "vitest";

// Run the browser exports in an isolated secure context with only web APIs.
// This catches transitive Node globals even when a bundler resolves every import.
it("loads all shared packages and derives addresses without Node globals", async () => {
  const bundle = await build({
    stdin: {
      contents: `
 import * as domain from "./packages/domain/src"
 import * as app from "./packages/application/src"
 import * as chain from "./packages/solana/src"
 export {domain,app,chain}
 `,
      resolveDir: process.cwd(),
    },
    bundle: true,
    platform: "browser",
    format: "iife",
    write: false,
    globalName: "garden",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const { domain, app, chain } = runInNewContext(`${bundle.outputFiles[0].text}\ngarden`, {
    crypto,
    isSecureContext: true,
    TextEncoder,
    TextDecoder,
    AbortSignal,
    AbortController,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    performance,
    URL,
    WebSocket,
    fetch,
    Headers,
    btoa,
    atob,
  }) as {
    domain: typeof import("@volgarden/domain");
    app: typeof import("../packages/application/src");
    chain: typeof import("@volgarden/solana");
  };
  expect(domain.payoutPpm(1n, 1n).stormPpm).toBe(500000n);
  expect(app.RunBots).toBeTypeOf("function");
  const c = await chain.createConfig({ admin: chain.VALIDATOR });
  expect(await chain.delegationAddresses(c.market)).toHaveLength(3);
  expect(chain.systemClock.nowMs()).toBeGreaterThan(0);
  expect(chain.systemRandom.next()).toBeLessThan(1);
});
