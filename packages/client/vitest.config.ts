import { configDefaults, defineConfig } from "vitest/config";
import { outsideTier } from "../../scripts/test-tiers.mjs";
import { testTimingPlugins } from "../../scripts/test-timings-config.mjs";

const contracts = (entry: string) =>
  new URL(`../contracts/src/${entry}.ts`, import.meta.url).pathname;

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@clockgrove\/contracts\/client$/u, replacement: contracts("client") },
      { find: /^@clockgrove\/contracts$/u, replacement: contracts("index") },
    ],
  },
  plugins: testTimingPlugins(),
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
