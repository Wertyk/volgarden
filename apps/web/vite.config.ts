import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import { defineConfig } from "vite";

const site = process.env.SITE_URL ?? "https://volgarden.fly.dev";
if (!/^https:\/\/[a-z\d.\-:[\]]+\/?$/i.test(site) || !URL.canParse(site)) {
  throw new Error("SITE_URL must be an HTTPS origin without a path");
}
const origin = new URL(site).origin;

export default defineConfig({
  build: { license: { fileName: "runtime-licenses.txt" } },
  plugins: [
    {
      name: "link-preview",
      transformIndexHtml: (html) => html.replaceAll("__SITE_ORIGIN__", origin),
    },
    {
      name: "precompress",
      apply: "build",
      writeBundle({ dir }) {
        if (!dir) return;
        // Include copied public files such as season.json as well as Vite chunks.
        for (const name of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
          if (!/\.(js|css|json|svg|html)$/.test(name)) continue;
          const path = join(dir, name);
          const data = readFileSync(path);
          writeFileSync(`${path}.gz`, gzipSync(data, { level: 9 }));
          writeFileSync(
            `${path}.br`,
            brotliCompressSync(data, {
              params: { [constants.BROTLI_PARAM_QUALITY]: 6 },
            }),
          );
        }
      },
    },
  ],
  // Codama uses process.env["NODE_ENV"], which Vite's dot-form dev rewrite skips.
  oxc: {
    define: { "process.env.NODE_ENV": JSON.stringify(process.env.NODE_ENV ?? "development") },
  },
  server: { proxy: { "/api": "http://127.0.0.1:8080", "/healthz": "http://127.0.0.1:8080" } },
});
