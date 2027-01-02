import { configDefaults, defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import { writeSourceLists } from "../../scripts/source-lists.mjs";
import { outsideTier } from "../../scripts/test-tiers.mjs";
import { testTimingPlugins } from "../../scripts/test-timings-config.mjs";

writeSourceLists();

// Verify the standalone installation before consuming it with optional peers.
class StandaloneFirst extends BaseSequencer {
  override async sort(files: TestSpecification[]) {
    const standalone = (file: TestSpecification) =>
      Number(file.moduleId.endsWith("/package.journey.test.ts"));
    return (await super.sort(files)).sort((a, b) => standalone(b) - standalone(a));
  }
}

export default defineConfig({
  plugins: testTimingPlugins(),
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    expect: { poll: { timeout: 30_000 } },
    // Each file starts its own workerd and PostgreSQL: two files keep a CI runner's four CPUs busy,
    // and more compete for them.
    maxWorkers: 2,
    sequence: { sequencer: StandaloneFirst },
    globalSetup: ["./test/installed-runtime.ts"],
    setupFiles: [`${import.meta.dirname}/../../scripts/test-file-limit.mjs`],
    environment: "node",
    include: ["test/**/*.test.ts"],
    exclude: [...configDefaults.exclude, ...outsideTier(import.meta.dirname)],
  },
});
