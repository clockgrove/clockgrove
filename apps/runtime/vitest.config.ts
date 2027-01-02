import { defineConfig } from "vitest/config";
import { writeSourceLists } from "../../scripts/source-lists.mjs";
import { outsideTier } from "../../scripts/test-tiers.mjs";
import { testTimingPlugins } from "../../scripts/test-timings-config.mjs";

writeSourceLists();

const offline = defineConfig({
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
  plugins: testTimingPlugins(),
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    expect: { poll: { timeout: 30_000 } },
    globalSetup: [`${import.meta.dirname}/test/hosted-worker-setup.ts`],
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

// Explicit package-level PostgreSQL runs need the same worker and database setup as test:runtime.
export default defineConfig(async ({ mode }) =>
  mode === "postgres" ||
  (mode === "runtime" && process.argv.some((arg) => arg.endsWith(".postgres.test.ts")))
    ? (await import("./vitest.runtime.config.js")).default
    : offline,
);
