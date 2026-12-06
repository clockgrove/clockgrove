import { defineConfig } from "vitest/config";
import { outsideTier } from "../../scripts/test-tiers.mjs";

export default defineConfig({
  root: import.meta.dirname,
  resolve: {
    alias: {
      "cloudflare:workers": `${import.meta.dirname}/test/cloudflare-native-fake.ts`,
      "cloudflare:workflows": `${import.meta.dirname}/test/cloudflare-native-fake.ts`,
      "agents/mcp/server": `${import.meta.dirname}/node_modules/agents/dist/mcp/server/index.js`,
      // The Agents SDK needs the Workers runtime; node-side tests never run its owner.
      agents: `${import.meta.dirname}/test/cloudflare-native-fake.ts`,
    },
  },
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    expect: { poll: { timeout: 30_000 } },
    setupFiles: [`${import.meta.dirname}/../../scripts/test-file-limit.mjs`],
    environment: "node",
    include: ["test/**/*.test.ts"],
    exclude: [
      "test/**/*.postgres.test.ts",
      "test/**/*.long-run.test.ts",
      ...outsideTier(import.meta.dirname),
    ],
  },
});
