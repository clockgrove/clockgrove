import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";
import { writeSourceLists } from "../../scripts/source-lists.mjs";
import { testTimingPlugins } from "../../scripts/test-timings-config.mjs";
import { worldOwnerWorker } from "./test/world-owner/worker-bundle.js";

writeSourceLists();

// pnpm test:long-run: the Journal parity of every committed Wave 1 scenario, the 30-day long runs
// and the reference-fixture one-year run against real PostgreSQL. The qualification workflow runs it, not
// per-PR CI. The files run in parallel, each on disposable PostgreSQL clusters of its own; the
// global setup joins their results into the Wave 2 evidence. The Wave 3 load curves run alone,
// under vitest.load-curves.config.ts.
export default defineConfig({
  root: import.meta.dirname,
  resolve: {
    alias: {
      "cloudflare:workers": `${import.meta.dirname}/test/cloudflare-native-fake.ts`,
      "cloudflare:workflows": `${import.meta.dirname}/test/cloudflare-native-fake.ts`,
      // The Agents SDK needs the Workers runtime; node-side tests never run its owner.
      agents: `${import.meta.dirname}/test/cloudflare-native-fake.ts`,
    },
  },
  plugins: testTimingPlugins(),
  test: {
    // Start both journal files with the native packs on the four-core qualification runner.
    // Give the fourth file the slot previously occupied by a fifth concurrent native process.
    ...(availableParallelism() === 4 ? { maxWorkers: 4, maxConcurrency: 4 } : {}),
    testTimeout: 30_000,
    hookTimeout: 30_000,
    expect: { poll: { timeout: 30_000 } },
    setupFiles: [`${import.meta.dirname}/../../scripts/test-file-limit.mjs`],
    environment: "node",
    include: ["test/**/*.long-run.test.ts"],
    exclude: ["test/load-curves.long-run.test.ts"],
    globalSetup: [
      "test/journal-long-runs.ts",
      `${import.meta.dirname}/../../packages/testkit/src/runtime.mjs`,
    ],
    provide: { runtimeWorker: worldOwnerWorker },
  },
});
