// Work done several pieces at a time, so that a long turn is still spoken and checked in time.

/**
 * Decision: sixteen calls at once, eight lines in each. A call speaks its lines one after another,
 * a second or so each, so a turn of over a hundred lines is spoken and checked within a play's
 * time (`RADIO_DEADLINE_MS`), and a usual turn is one call.
 */
export const CALLS_AT_ONCE = 16;
export const LINES_PER_CALL = 8;

/**
 * The results of `work` on each item, in the items' order. Once one is `bad` no more are started,
 * and the items that never ran are left out.
 */
export async function atOnce<T, R>(
  items: readonly T[],
  work: (item: T) => Promise<R>,
  bad: (result: R) => boolean,
): Promise<R[]> {
  const results: R[] = [];
  const pending = items.entries();
  let stopped = false;
  await Promise.all(
    Array.from({ length: CALLS_AT_ONCE }, async () => {
      while (!stopped) {
        const { value, done } = pending.next();
        if (done) return;
        const result = await work(value[1]);
        results[value[0]] = result;
        stopped ||= bad(result);
      }
    }),
  );
  return results.filter((_, index) => index in results);
}
