import { defineConfig } from "vitest/config";
import { writeSourceLists } from "./source-lists.mjs";
import { testTimingPlugins } from "./test-timings-config.mjs";

writeSourceLists();

// `pnpm record:scene-messages` (issue 595) is a recording, not a test. Vitest runs it only because
// the native runtime harness it reuses is TypeScript and asserts with Vitest's `expect`. The
// harness bounds its child at 240 s, plus its own 60 s parent margin and 60 s for teardown.
export default defineConfig({
  plugins: testTimingPlugins(),
  test: {
    testTimeout: 360_000,
    hookTimeout: 30_000,
    expect: { poll: { timeout: 30_000 } },
    environment: "node",
    include: ["scripts/record-scene-messages.session.mjs"],
    disableConsoleIntercept: true,
    reporters: ["dot"],
  },
});
