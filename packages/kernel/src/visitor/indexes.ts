// package-export: *

import { type CarryingMap, indexVisitorFacts } from "./loads.js";
import { indexVisitorBindings } from "./possessions.js";
import { indexVisitorDescriptions } from "./things.js";

/**
 * Builds the indexes an act or a look finds what a pack says of a thing through (its descriptions,
 * conditions, media players, bindings and facts), once per pack. They belong to the pack, not to any
 * state: a host calls this when it loads the pack, so not even the first act walks the pack.
 */
export function indexVisitorMap(policy: CarryingMap): void {
  indexVisitorDescriptions(policy);
  indexVisitorBindings(policy);
  indexVisitorFacts(policy);
}
