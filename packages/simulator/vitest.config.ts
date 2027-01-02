import { availableParallelism } from "node:os";
import { configDefaults, defineConfig } from "vitest/config";
import { writeSourceLists } from "../../scripts/source-lists.mjs";
import { outsideTier } from "../../scripts/test-tiers.mjs";
import { testTimingPlugins } from "../../scripts/test-timings-config.mjs";

writeSourceLists();

export default defineConfig({
  plugins: testTimingPlugins(),
  test: {
    // Root test and test:tier1 schedule 25% of CPUs as concurrent package tasks.
    // Give each CPU-heavy pool its share (four files) on larger hosts.
    ...(process.env.TURBO_HASH && availableParallelism() > 4 ? { maxWorkers: 4 } : {}),
    environment: "node",
    include: ["test/**/*.test.ts"],
    // Full reference-fixture runs in workerd and through the CLI run via vitest.long-run.config.ts.
    exclude: [
      ...configDefaults.exclude,
      "test/**/*.long-run.test.ts",
      ...outsideTier(import.meta.dirname),
    ],
    // The conformance suite starts actual workerd (Wrangler bundling plus Miniflare) per pack.
    testTimeout: 240000,
    hookTimeout: 240000,
    expect: { poll: { timeout: 30_000 } },
    setupFiles: [`${import.meta.dirname}/../../scripts/test-file-limit.mjs`],
  },
});
