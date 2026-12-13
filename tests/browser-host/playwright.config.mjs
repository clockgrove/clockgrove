import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { defineConfig } from "playwright/test";
import { root } from "../../scripts/browser-host/build.mjs";

// One id per run. The runner loads this config before it starts workers, and workers inherit it, so
// a replacement worker (after a failure) adds to its engine's report instead of starting a new one.
process.env.BROWSER_HOST_RUN ??= randomUUID();

export default defineConfig({
  testDir: ".",
  testMatch: "host.spec.mjs",
  // Existing host parity suite deadline per frozen scenario.
  timeout: 240_000,
  expect: { timeout: 30_000 },
  workers: 1,
  retries: 0,
  outputDir: "../../.qualification/browser-host/results",
  reporter: [
    ["list"],
    ["json", { outputFile: join(root, ".qualification/browser-host/playwright.json") }],
  ],
  projects: ["chromium", "firefox", "webkit"].map((browserName) => ({
    name: browserName,
    use: { browserName, headless: true },
  })),
});
