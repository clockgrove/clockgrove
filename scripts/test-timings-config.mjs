import "./feature-lists.mjs";
import TestTimingReporter from "./test-timing-reporter.mjs";
// configureVitest runs after CLI reporter resolution: --reporter=json must not disable timings.
export function testTimingPlugins() {
  if (!process.env.CLOCKGROVE_TEST_TIMINGS_DIR) return [];
  return [
    {
      name: "clockgrove-test-timings",
      configureVitest({ vitest }) {
        if (!vitest.config.reporters.some((reporter) => reporter.timingReporter))
          vitest.config.reporters.push(new TestTimingReporter());
      },
    },
  ];
}
