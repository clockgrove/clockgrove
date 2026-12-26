import { configDefaults, defineConfig } from "vitest/config";
import { writeSourceLists } from "./scripts/source-lists.mjs";
import { outsideTier } from "./scripts/test-tiers.mjs";
import { testTimingPlugins } from "./scripts/test-timings-config.mjs";

writeSourceLists();

// Each package project loads the per-file time limit from its own config.
const limit = `${import.meta.dirname}/scripts/test-file-limit.mjs`;
// The root tests' files outside the run's tier (scripts/test-tiers.mjs).
const exclude = [
  ...configDefaults.exclude,
  ...outsideTier(import.meta.dirname, [`${import.meta.dirname}/tests`]),
];

export default defineConfig({
  plugins: testTimingPlugins(),
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    expect: { poll: { timeout: 30_000 } },
    projects: [
      "packages/*",
      {
        plugins: testTimingPlugins(),
        test: {
          name: "infra",
          testTimeout: 30_000,
          hookTimeout: 30_000,
          expect: { poll: { timeout: 30_000 } },
          setupFiles: [limit],
          exclude,
          environment: "node",
          include: ["tests/infra/**/*.test.ts", "tests/infra/**/*.test.mjs"],
        },
      },
      {
        plugins: testTimingPlugins(),
        test: {
          name: "cloud",
          // One file at a time: three `world:deploy --plan` runs (world-deploy's fixture, world-zone's
          // two) each build, scan and plan on a 4-CPU runner, and side by side each file took two
          // to three times its own time against its per-file budget (issue 1773). A file's own tests
          // still run at once.
          fileParallelism: false,
          testTimeout: 30_000,
          hookTimeout: 30_000,
          expect: { poll: { timeout: 30_000 } },
          setupFiles: [limit],
          exclude,
          environment: "node",
          include: ["tests/cloud/**/*.test.mjs"],
        },
      },
      {
        plugins: testTimingPlugins(),
        test: {
          name: "ci-controls",
          testTimeout: 30_000,
          hookTimeout: 30_000,
          expect: { poll: { timeout: 30_000 } },
          setupFiles: [limit],
          exclude,
          environment: "node",
          include: [
            "tests/ci/regressions.test.mjs",
            "tests/ci/boundary-run.journey.test.mjs",
            "tests/ci/browser-host.journey.test.mjs",
            "tests/ci/distributed-long-run.test.mjs",
            "tests/ci/qualify-distributed-manifests.test.mjs",
            "tests/ci/qualify-wave1-long-runs.test.mjs",
            "tests/ci/qualify-wave1.test.mjs",
            "tests/ci/qualify-wave2.test.mjs",
            "tests/ci/qualify-wave3.test.mjs",
            "tests/ci/qualify-wave5.test.mjs",
            "tests/ci/qualify-wave6.test.mjs",
            "tests/ci/qualify-wave7.test.mjs",
            "tests/ci/qualify-wave8.test.mjs",
            "tests/ci/wave8-manifest.test.mjs",
            "tests/ci/wave8-entry.test.mjs",
            "tests/ci/product-eval.test.mjs",
            "tests/ci/runtime-timings.test.mjs",
            "tests/ci/test-timings.test.mjs",
            "tests/ci/testkit-runtime.test.mjs",
            "tests/ci/test-tiers.test.mjs",
            "tests/ci/tier-headers.test.mjs",
            "tests/ci/private-game-engine.journey.test.mjs",
            "tests/ci/doc-terms.test.mjs",
            "tests/ci/affected.test.mjs",
            "tests/ci/schema-releases.journey.test.mjs",
            "tests/ci/merged-upgrades.journey.test.mjs",
            "tests/ci/parallel-features.journey.test.mjs",
            "tests/ci/red-tier-report.test.mjs",
            "tests/ci/hosted-qualification.test.mjs",
            "tests/ci/workers-logs.test.mjs",
          ],
        },
      },
    ],
  },
});
