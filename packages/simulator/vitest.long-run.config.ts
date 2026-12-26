import { defineConfig } from "vitest/config";
import { writeSourceLists } from "../../scripts/source-lists.mjs";
import { testTimingPlugins } from "../../scripts/test-timings-config.mjs";

writeSourceLists();

// pnpm test:long-run: full committed-scenario runs that the qualification workflow runs, not per-PR CI.
export default defineConfig({
  plugins: testTimingPlugins(),
  test: {
    environment: "node",
    include: ["test/**/*.long-run.test.ts"],
    testTimeout: 240000,
    hookTimeout: 240000,
    expect: { poll: { timeout: 30_000 } },
    setupFiles: [`${import.meta.dirname}/../../scripts/test-file-limit.mjs`],
  },
});
