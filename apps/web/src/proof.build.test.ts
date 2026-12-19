import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { createConfig, SYSTEM_PROGRAM } from "@volgarden/solana";
import { build } from "vite";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

import { http } from "../../server/src/http";
import { Live } from "../../server/src/live";

const root = fileURLToPath(new URL("../", import.meta.url));
const dist = mkdtempSync(join(tmpdir(), "garden-dist-"));
afterAll(() => rmSync(dist, { recursive: true, force: true }));
afterEach(() => vi.unstubAllEnvs());
beforeAll(async () => {
  vi.stubEnv("SITE_URL", undefined);
  vi.stubEnv("NODE_ENV", "production");
  await build({
    root,
    logLevel: "error",
    build: { outDir: dist, emptyOutDir: true },
    plugins: [
      {
        name: "svg-fixture",
        generateBundle() {
          this.emitFile({ type: "asset", fileName: "assets/test.svg", source: "<svg/>" });
        },
      },
    ],
  });
  vi.unstubAllEnvs();
});

it("precompresses the entire site and keeps the replay below 400 KB", () => {
  const files = readdirSync(dist, { recursive: true, encoding: "utf8" });
  for (const ext of ["js", "css", "json", "html", "svg"]) {
    const originals = files.filter((name) => name.endsWith(`.${ext}`));
    expect(originals.length).toBeGreaterThan(0);
    for (const name of originals) {
      const file = join(dist, name);
      for (const [suffix, decompress] of [
        [".br", brotliDecompressSync],
        [".gz", gunzipSync],
      ] as const) {
        const bytes = readFileSync(file + suffix);
        expect(decompress(bytes).equals(readFileSync(file))).toBe(true);
        if (name === "season.json") expect(bytes.length).toBeLessThan(400000);
      }
    }
  }
});

it("ships the font copyrights, OFL terms and runtime notices", () => {
  const notices = readFileSync(join(root, "../../THIRD_PARTY_NOTICES.md"), "utf8");
  expect(readFileSync(join(dist, "THIRD_PARTY_NOTICES.txt"), "utf8")).toBe(notices);
  for (const font of ["@fontsource-variable/fraunces", "@fontsource/ibm-plex-mono"]) {
    const license = readFileSync(join(root, "node_modules", font, "LICENSE"), "utf8").trim();
    expect(notices.includes(license)).toBe(true);
  }
  const runtime = readFileSync(join(dist, "runtime-licenses.txt"), "utf8");
  for (const text of [
    "react-dom",
    "scheduler",
    "Meta Platforms",
    "@solana/addresses",
    "Solana Labs",
    "Nicolaas Johannes Out",
    "Permission is hereby granted",
  ]) {
    expect(runtime).toContain(text);
  }
});

function checkPreview(file: string, origin: string) {
  const html = readFileSync(file, "utf8");
  const title = "VolGarden: trade how hard the price shakes";
  const description =
    "Don't guess where the price goes. Guess how hard it shakes. A live volatility market on Solana devnet, no wallet needed.";
  expect(html).toContain(`<link rel="canonical" href="${origin}/"`);
  expect(html).toContain(`property="og:url" content="${origin}/"`);
  expect(html).toContain('property="og:image:width" content="1200"');
  expect(html).toContain('property="og:image:height" content="630"');
  expect(html).toContain('name="twitter:card" content="summary_large_image"');
  for (const prefix of ['property="og', 'name="twitter']) {
    expect(html).toContain(`${prefix}:title" content="${title}"`);
    expect(html).toContain(`${prefix}:description" content="${description}"`);
    expect(html).toContain(`${prefix}:image" content="${origin}/og.jpg"`);
    expect(html).toMatch(new RegExp(`${prefix}:image:alt" content="[^"]+"`));
  }
}

it("serves the default preview on both routes and a JPEG to a plain HTTP client", async () => {
  checkPreview(join(dist, "index.html"), "https://volgarden.fly.dev");
  const app = http({
    root: dist,
    config: await createConfig({ admin: SYSTEM_PROGRAM }),
    sponsor: SYSTEM_PROGRAM,
    live: new Live(
      () => {},
      () => [],
    ),
    seasonId: () => undefined,
    fly: false,
    log: () => {},
    join: async () => null,
    relay: async () => "",
    capacity: async () => false,
    health: async () => ({ crankAgeSeconds: 0, crankAgeSlots: "0", sponsorLamports: "0" }),
  });
  for (const path of ["/", "/proof"]) {
    const response = await app.request(path);
    expect(await response.text()).toBe(readFileSync(join(dist, "index.html"), "utf8"));
  }
  const image = await app.request("/og.jpg");
  expect(image.status).toBe(200);
  expect(image.headers.get("content-type")).toBe("image/jpeg");
  expect(
    Buffer.from(await image.arrayBuffer()).equals(readFileSync(join(root, "public/og.jpg"))),
  ).toBe(true);
});

it("builds absolute preview links for a different HTTPS origin", async () => {
  const origin = "https://garden.example:8443";
  vi.stubEnv("SITE_URL", origin);
  const outDir = join(dist, "custom");
  await build({ root, logLevel: "silent", build: { outDir } });
  checkPreview(join(outDir, "index.html"), origin);
});

it.each([
  "",
  "garden.example",
  "http://garden.example",
  "https://garden.example/proof",
  "https://garden.example/a/..",
  "https://garden.example?campaign",
  "https://garden.example#",
  "https://user@garden.example",
  "https://garden.example\\path",
  'https://garden.example"',
])("refuses SITE_URL %j at build time", async (value) => {
  vi.stubEnv("SITE_URL", value);
  await expect(build({ root, logLevel: "silent", build: { write: false } })).rejects.toThrow(
    /SITE_URL/,
  );
});
