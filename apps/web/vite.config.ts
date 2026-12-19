import { defineConfig } from "vite";

export default defineConfig({
  // Codama uses process.env["NODE_ENV"], which Vite's dot-form dev rewrite skips.
  oxc: {
    define: { "process.env.NODE_ENV": JSON.stringify(process.env.NODE_ENV ?? "development") },
  },
  server: { proxy: { "/api": "http://127.0.0.1:8080", "/healthz": "http://127.0.0.1:8080" } },
});
