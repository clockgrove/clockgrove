import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@clockgrove/contracts": new URL("../contracts/src/index.ts", import.meta.url).pathname,
    },
  },
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    expect: { poll: { timeout: 30_000 } },
    setupFiles: [`${import.meta.dirname}/../../scripts/test-file-limit.mjs`],
    environment: "node",
    include: ["test/**/*.test.ts"],
  },
});
