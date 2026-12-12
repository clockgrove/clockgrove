import { availableParallelism } from "node:os";
import { configDefaults, defineConfig } from "vitest/config";
import { outsideTier } from "../../scripts/test-tiers.mjs";
import { testTimingPlugins } from "../../scripts/test-timings-config.mjs";

const shared = {
  root: import.meta.dirname,
  resolve: {
    alias: {
      "@clockgrove/contracts/trusted": new URL("../contracts/src/trusted.ts", import.meta.url)
        .pathname,
      "@clockgrove/contracts": new URL("../contracts/src/index.ts", import.meta.url).pathname,
      "@clockgrove/application": new URL("../application/src/index.ts", import.meta.url).pathname,
    },
  },
  plugins: testTimingPlugins(),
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
      "../../tests/ci/postgres-failure-log.postgres.test.mjs",
      "../../tests/ci/wave8-entry.test.mjs",
      "../../tests/ci/scenario-matrix.test.mjs",
      "../../tests/ci/qualify-wave1-long-runs.test.mjs",
      "../../tests/ci/qualify-wave1.test.mjs",
      "../../tests/ci/qualify-wave2.test.mjs",
      "../../tests/ci/qualify-wave3.test.mjs",
      "../../tests/ci/runtime-timings.test.mjs",
      "../../tests/ci/test-timings.test.mjs",
      "../../tests/ci/testkit-runtime.test.mjs",
      "../../tests/ci/test-tiers.test.mjs",
      "../../tests/ci/affected.test.mjs",
      "../../tests/ci/red-tier-report.test.mjs",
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

const failureLog = "../../tests/ci/postgres-failure-log.postgres.test.mjs";

export default defineConfig({
  plugins: testTimingPlugins(),
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    expect: { poll: { timeout: 30_000 } },
    // This file starts nested PostgreSQL/Vitest runs; finish it before competing fixture launches.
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
          include: [failureLog],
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
          exclude: [...shared.test.exclude, failureLog],
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
