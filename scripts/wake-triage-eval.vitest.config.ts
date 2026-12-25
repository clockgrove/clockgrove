import { defineConfig } from "vitest/config";
import { writeSourceLists } from "./source-lists.mjs";
import { testTimingPlugins } from "./test-timings-config.mjs";

writeSourceLists();

export default defineConfig({
  plugins: testTimingPlugins(),
  test: {
    // Matches the evaluation runner's thirty-minute bound.
    testTimeout: 1_800_000,
    hookTimeout: 30_000,
    expect: { poll: { timeout: 30_000 } },
    environment: "node",
    include: ["scripts/wake-triage-eval.session.mjs"],
    reporters: ["dot"],
  },
});
