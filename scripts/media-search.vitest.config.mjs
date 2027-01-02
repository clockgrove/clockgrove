// Run only with the standalone GroveIndex tool. Reuse the PostgreSQL and Worker harness.
import runtime from "../apps/runtime/vitest.runtime.config.ts";

const parallel = runtime.test.projects.at(-1);
export default {
  ...parallel,
  test: {
    ...parallel.test,
    include: [
      "../../scripts/media-search.session.mjs",
      "../../scripts/media-search-guest.session.mjs",
    ],
    maxWorkers: 2,
  },
};
