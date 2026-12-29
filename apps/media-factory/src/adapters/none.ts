import type { KnownImageMatcher } from "../ports.js";

/**
 * The only known-illegal-image matcher this factory ships. Matching against a hash list needs a
 * partner's approval. Only this adapter denotes absence, distinct from a partner outage.
 */
export const noKnownImageMatcher: KnownImageMatcher = {
  ready: false,
  match() {
    throw new Error("no known-image matcher is configured");
  },
  async report() {},
};
