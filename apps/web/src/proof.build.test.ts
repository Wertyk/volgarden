import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { build } from "vite";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));
const dist = mkdtempSync(join(tmpdir(), "garden-dist-"));
afterAll(() => rmSync(dist, { recursive: true, force: true }));
beforeAll(async () => {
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
