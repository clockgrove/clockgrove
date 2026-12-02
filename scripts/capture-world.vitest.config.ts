import { defineConfig } from "vitest/config";

// The capture tool (issue 619): `scripts/capture-world.mjs` and `qualify:wave4` (`pnpm test:visual`)
// draw the golden states through this config, by hand, to produce pictures a person approves. No
// CI test run uses it, so the per-file limit does not apply (docs/runbooks/testing.md). It needs the
// pinned Playwright Chromium.
export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    expect: { poll: { timeout: 30_000 } },
    environment: "node",
    include: ["tests/visual/golden-states.journey.browser.test.mjs"],
    fileParallelism: false,
  },
});
