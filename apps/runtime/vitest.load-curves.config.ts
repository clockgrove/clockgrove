import { defineConfig } from "vitest/config";
import { writeSourceLists } from "../../scripts/source-lists.mjs";
import { testTimingPlugins } from "../../scripts/test-timings-config.mjs";

writeSourceLists();

// `pnpm run qualify:wave3:load-curves` (scripts/ci/qualify-wave3-load-curves.mjs): the Wave 3 load
// curves, alone on the host, so no other suite shares the CPU or PostgreSQL while they are measured.
// `pnpm test:long-run` leaves this file out for the same reason.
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
    testTimeout: 30_000,
    hookTimeout: 30_000,
    expect: { poll: { timeout: 30_000 } },
    setupFiles: [`${import.meta.dirname}/../../scripts/test-file-limit.mjs`],
    environment: "node",
    include: ["test/load-curves.long-run.test.ts"],
  },
});
