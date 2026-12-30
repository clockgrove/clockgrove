import { availableParallelism } from "node:os";
import { configDefaults, defineConfig } from "vitest/config";
import { writeSourceLists } from "../../scripts/source-lists.mjs";
import { outsideTier } from "../../scripts/test-tiers.mjs";
import { testTimingPlugins } from "../../scripts/test-timings-config.mjs";

writeSourceLists();

const diagnostics = "../../tests/ci/postgres-failure-log.postgres.test.mjs";
const shared = {
  root: import.meta.dirname,
  resolve: {
    alias: {
      "@clockgrove/contracts/client": new URL("../contracts/src/client.ts", import.meta.url)
        .pathname,
      "@clockgrove/contracts/trusted": new URL("../contracts/src/trusted.ts", import.meta.url)
        .pathname,
      "@clockgrove/contracts": new URL("../contracts/src/index.ts", import.meta.url).pathname,
      "@clockgrove/application": new URL("../application/src/index.ts", import.meta.url).pathname,
    },
  },
  test: {
    // Root test and test:tier1 schedule 25% of CPUs as concurrent package tasks.
    // Give each CPU-heavy pool its share (four files) on larger hosts.
    ...(process.env.TURBO_HASH && availableParallelism() > 4 ? { maxWorkers: 4 } : {}),
    testTimeout: 30_000,
    hookTimeout: 30_000,
    expect: { poll: { timeout: 30_000 } },
    setupFiles: [`${import.meta.dirname}/../../scripts/test-file-limit.mjs`],
    environment: "node" as const,
    include: [
      "test/**/*.test.ts",
      "test/**/*.test.mjs",
      "../../tests/soak/**/*.test.mjs",
      "../../tests/infra/**/*.test.ts",
      "../../tests/infra/**/*.test.mjs",
      "../../tests/ci/regressions.test.mjs",
      "../../tests/ci/browser-host.journey.test.mjs",
      diagnostics,
      "../../tests/ci/wave8-entry.test.mjs",
      "../../tests/ci/product-eval.test.mjs",
      "../../tests/ci/scenario-matrix.test.mjs",
      "../../tests/ci/distributed-long-run.test.mjs",
      "../../tests/ci/qualification-runtime.test.mjs",
      "../../tests/ci/qualify-distributed-manifests.test.mjs",
      "../../tests/ci/qualify-wave1-long-runs.test.mjs",
      "../../tests/ci/qualify-wave1.test.mjs",
      "../../tests/ci/qualify-wave2.test.mjs",
      "../../tests/ci/qualify-wave3.test.mjs",
      "../../tests/ci/qualify-wave5.test.mjs",
      "../../tests/ci/qualify-wave6.test.mjs",
      "../../tests/ci/qualify-wave7.test.mjs",
      "../../tests/ci/qualify-wave8.test.mjs",
      "../../tests/ci/wave8-manifest.test.mjs",
      "../../tests/ci/runtime-timings.test.mjs",
      "../../tests/ci/test-timings.test.mjs",
      "../../tests/ci/testkit-runtime.test.mjs",
      "../../tests/ci/test-tiers.test.mjs",
      "../../tests/ci/tier-headers.test.mjs",
      "../../tests/ci/test-one.journey.test.mjs",
      "../../tests/ci/private-game-engine.journey.test.mjs",
      "../../tests/ci/affected.test.mjs",
      "../../tests/ci/golden-inputs.test.mjs",
      "../../tests/ci/schema-releases.journey.test.mjs",
      "../../tests/ci/merged-upgrades.journey.test.mjs",
      "../../tests/ci/red-tier-report.test.mjs",
      "../../tests/ci/hosted-qualification.test.mjs",
      "../../tests/ci/workers-logs.test.mjs",
    ],
    exclude: [
      ...configDefaults.exclude,
      ...outsideTier(import.meta.dirname, [
        import.meta.dirname,
        `${import.meta.dirname}/../../tests`,
      ]),
    ],
  },
};

export default defineConfig({
  plugins: testTimingPlugins(),
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    expect: { poll: { timeout: 30_000 } },
    // PostgreSQL diagnostic fixtures run before CPU-heavy infrastructure tests share the pool.
    projects: [
      {
        ...shared,
        plugins: testTimingPlugins(),
        test: {
          ...shared.test,
          testTimeout: 30_000,
          hookTimeout: 30_000,
          expect: { poll: { timeout: 30_000 } },
          setupFiles: [`${import.meta.dirname}/../../scripts/test-file-limit.mjs`],
          name: "failure-log",
          include: [diagnostics],
          maxWorkers: 1,
          sequence: { groupOrder: 0 },
        },
      },
      {
        ...shared,
        plugins: testTimingPlugins(),
        test: {
          ...shared.test,
          testTimeout: 30_000,
          hookTimeout: 30_000,
          expect: { poll: { timeout: 30_000 } },
          setupFiles: [`${import.meta.dirname}/../../scripts/test-file-limit.mjs`],
          name: "parallel",
          exclude: [...shared.test.exclude, diagnostics],
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
