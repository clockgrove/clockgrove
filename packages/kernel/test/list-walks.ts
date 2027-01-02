/** The array methods that look at one item after another; `slice` and `splice` only copy. */
const WALKS = [
  "entries",
  "every",
  "filter",
  "find",
  "findIndex",
  "flatMap",
  "forEach",
  "map",
  "reduce",
  "some",
  "values",
  Symbol.iterator,
] as const;

/**
 * Each walk `run` starts over a world's list of at least `least` things, by the method that walks
 * it and the function that calls that.
 */
export function listWalks(least: number, run: () => void): readonly string[] {
  const walks: string[] = [];
  const methods = Array.prototype as unknown as Record<
    PropertyKey,
    (...given: readonly unknown[]) => unknown
  >;
  const own = new Map(WALKS.map((name) => [name, methods[name]!]));
  // Naming the caller may itself walk a list, which is not counted.
  let naming = false;
  try {
    for (const [name, method] of own)
      methods[name] = function (this: readonly unknown[], ...given) {
        if (!naming && this.length >= least && Object.hasOwn(Object(this[0]), "objectId")) {
          naming = true;
          walks.push(`${String(name)} ${new Error().stack?.split("\n")[2]?.trim()}`);
          naming = false;
        }
        return Reflect.apply(method, this, given);
      };
    run();
  } finally {
    for (const [name, method] of own) methods[name] = method;
  }
  return walks;
}
