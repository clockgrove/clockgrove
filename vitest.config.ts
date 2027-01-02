import { configDefaults, defineConfig } from "vitest/config";
import { writeSourceLists } from "./scripts/source-lists.mjs";
import { outsideTier } from "./scripts/test-tiers.mjs";
import { testTimingPlugins } from "./scripts/test-timings-config.mjs";

writeSourceLists();

// `pnpm test:replay` runs tests/replay from the root without --config, so this file is its config;
// without it the run would keep Vitest's 5 s default timeout.
export default defineConfig({
  plugins: testTimingPlugins(),
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    expect: { poll: { timeout: 30_000 } },
    setupFiles: [`${import.meta.dirname}/scripts/test-file-limit.mjs`],
    environment: "node",
    exclude: [
      ...configDefaults.exclude,
      ...outsideTier(import.meta.dirname, [`${import.meta.dirname}/tests`]),
    ],
  },
});
