import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.pw.ts",
  workers: 2,
  use: { baseURL: "http://127.0.0.1:5187", reducedMotion: "reduce" },
  webServer: {
    command: "pnpm dev --host 127.0.0.1 --port 5187 --strictPort",
    url: "http://127.0.0.1:5187",
  },
  projects: [
    { name: "desktop", use: { viewport: { width: 1440, height: 785 } } },
    {
      name: "phone",
      use: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
    },
  ],
});
