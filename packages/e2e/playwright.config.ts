import { defineConfig } from "@playwright/test";

// `pnpm test:e2e` builds the web app and starts the real game server (which also serves the built
// pages) on E2E_PORT, then runs the specs in tests/ against it. These are *.e2e.ts files so the
// unit-test runner (vitest, `pnpm test`) never picks them up.
const port = Number(process.env.E2E_PORT ?? 4173);

export default defineConfig({
  testDir: "tests",
  testMatch: "**/*.e2e.ts",
  outputDir: "test-results",
  fullyParallel: true,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["list"]] : "list",
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    screenshot: "only-on-failure",
    // Animations off for every spec (CLB-109): pages follow prefers-reduced-motion, so cards and the
    // rest appear in place at once. tests/effects.e2e.ts turns motion back on to check the effects.
    reducedMotion: "reduce",
  },
  webServer: {
    command: `pnpm --filter @clubhouse/web build && TRUST_PROXY=true PORT=${port} pnpm --filter @clubhouse/server start`,
    url: `http://127.0.0.1:${port}/health`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
