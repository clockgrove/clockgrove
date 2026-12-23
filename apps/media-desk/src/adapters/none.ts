import type { KnownImageMatcher } from "../ports.js";

/**
 * The only known-illegal-image matcher this desk ships. Matching against a hash list needs a
 * partner's approval (issue #1926), so none is wired in: `ready` is false and a desk using this
 * matcher accepts no photos, which is why `match` is never called.
 */
export const noKnownImageMatcher: KnownImageMatcher = {
  ready: false,
  match() {
    throw new Error("no known-image matcher is configured");
  },
  async report() {},
};
