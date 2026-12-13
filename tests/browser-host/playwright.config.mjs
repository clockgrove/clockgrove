import { join } from "node:path";
import { defineConfig } from "playwright/test";
import { root } from "../../scripts/browser-host/build.mjs";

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
