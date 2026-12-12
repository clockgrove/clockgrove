import { join } from "node:path";
import { defineConfig } from "vitest/config";
import { testTimingPlugins } from "./test-timings-config.mjs";

// The conformance run of `pnpm run goldens:regenerate` (scripts/regenerate-goldens.mjs) is a command,
// not a test run: it replays every committed scenario (CLOCKGROVE_CONFORMANCE_EVERY_SCENARIO), about
// 130 s on one machine, to rewrite the references. CI runs the same file through
// packages/simulator/vitest.config.ts, held to the per-file limit, and its every-scenario replay through
// the nightly long-run config.
export default defineConfig({
  root: join(import.meta.dirname, "..", "packages", "simulator"),
  plugins: testTimingPlugins(),
  test: {
    environment: "node",
    include: ["test/conformance/conformance.test.ts"],
    testTimeout: 240000,
    hookTimeout: 240000,
    expect: { poll: { timeout: 30_000 } },
  },
});
