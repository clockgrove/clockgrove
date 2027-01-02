/**
 * The listing's own work: `visited` counts each record a loop goes through, `lookups` each read
 * or write of a Map, Set or WeakMap. Both are counted where they happen.
 */
// package-export
export interface ListingSteps {
  visited: number;
  lookups: number;
}
let counting: ListingSteps | undefined;
/** One record visited. */
export function visit() {
  if (counting) counting.visited += 1;
}
/** One Map, Set or WeakMap read or write: `op(map.get(key))` passes the result through. */
export function op<T>(value: T): T {
  if (counting) counting.lookups += 1;
  return value;
}

/** Runs `run`, counting the listing steps it takes. Tests measure growth with it, not the clock. */
// package-export
export function countListingSteps<T>(run: () => T): { result: T; steps: ListingSteps } {
  const steps = { visited: 0, lookups: 0 };
  const outer = counting;
  counting = steps;
  try {
    return { result: run(), steps };
  } finally {
    counting = outer;
  }
}
