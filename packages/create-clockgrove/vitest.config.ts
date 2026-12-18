import { configDefaults, defineConfig } from "vitest/config";
import { outsideTier } from "../../scripts/test-tiers.mjs";
import { testTimingPlugins } from "../../scripts/test-timings-config.mjs";

export default defineConfig({
  plugins: testTimingPlugins(),
  test: {
    // Package journeys share the runner's npm cache.
    maxWorkers: 1,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    expect: { poll: { timeout: 30_000 } },
    globalSetup: ["./test/installed-world.ts"],
    setupFiles: [`${import.meta.dirname}/../../scripts/test-file-limit.mjs`],
    environment: "node",
    include: ["test/**/*.test.ts"],
    exclude: [...configDefaults.exclude, ...outsideTier(import.meta.dirname)],
  },
});
