import { defineConfig } from "vitest/config";

if (process.env.CI !== "true")
  throw new Error(
    "real browser journey requires explicit CI invocation after pinned browser installation",
  );

export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    expect: { poll: { timeout: 30_000 } },
    setupFiles: [`${import.meta.dirname}/../../scripts/test-file-limit.mjs`],
    environment: "node",
    // The Wave 4 §15.1 browser suites: test:e2e and test:a11y.
    include: [
      "tests/e2e/arrival-truth.journey.browser.test.mjs",
      "tests/e2e/mcp-installation.journey.browser.test.mjs",
      "tests/e2e/research.journey.browser.test.mjs",
      "tests/e2e/conversation-states.journey.browser.test.mjs",
      "tests/accessibility/text-path.journey.browser.test.mjs",
      // World content drawn by the product renderer on both backends, under SwiftShader.
      "tests/ci/renderer-content.journey.browser.test.mjs",
    ],
    // Journeys run one at a time, so neither one's measured deadline shares the host with the other.
    fileParallelism: false,
  },
});
