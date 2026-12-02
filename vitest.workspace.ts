import { defineConfig } from "vitest/config";

// Each package project loads the per-file time limit from its own config.
const limit = `${import.meta.dirname}/scripts/test-file-limit.mjs`;

export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    expect: { poll: { timeout: 30_000 } },
    projects: [
      "packages/*",
      {
        test: {
          name: "infra",
          testTimeout: 30_000,
          hookTimeout: 30_000,
          expect: { poll: { timeout: 30_000 } },
          setupFiles: [limit],
          environment: "node",
          include: ["tests/infra/**/*.test.ts", "tests/infra/**/*.test.mjs"],
        },
      },
      {
        test: {
          name: "cloud",
          testTimeout: 30_000,
          hookTimeout: 30_000,
          expect: { poll: { timeout: 30_000 } },
          setupFiles: [limit],
          environment: "node",
          include: ["tests/cloud/**/*.test.mjs"],
        },
      },
      {
        test: {
          name: "ci-controls",
          testTimeout: 30_000,
          hookTimeout: 30_000,
          expect: { poll: { timeout: 30_000 } },
          setupFiles: [limit],
          environment: "node",
          include: [
            "tests/ci/regressions.test.mjs",
            "tests/ci/journey-steps.test.mjs",
            "tests/ci/qualify-wave1-long-runs.test.mjs",
            "tests/ci/qualify-wave1.test.mjs",
            "tests/ci/qualify-wave2.test.mjs",
            "tests/ci/qualify-wave3.test.mjs",
            "tests/ci/qualify-wave4-evidence.test.mjs",
            "tests/ci/qualify-wave5.test.mjs",
          ],
        },
      },
    ],
  },
});
