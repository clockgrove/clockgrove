import { configDefaults, defineConfig } from "vitest/config";
import { outsideTier } from "../../scripts/test-tiers.mjs";

export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    expect: { poll: { timeout: 30_000 } },
    setupFiles: [`${import.meta.dirname}/../../scripts/test-file-limit.mjs`],
    environment: "node",
    include: ["test/**/*.test.ts"],
    exclude: [...configDefaults.exclude, ...outsideTier(import.meta.dirname)],
  },
});
