import { compareUtf16 } from "@clockgrove/domain";
import type { StoredEvent } from "./journal-reader.js";

/** What the order reads of an event. */
export type OrderedEvent = Pick<
  StoredEvent,
  "eventId" | "partitionId" | "partitionSequence" | "simulationTime" | "causationId"
>;

/** A cause that comes after its own effect in its place's record, or a circle of causes. */
export class ReadingOrderError extends Error {
  override readonly name = "ReadingOrderError";
}

/**
 * The records of a world's places as one list ([places](../../../docs/protocols/places.md)). Each
 * record keeps its own order, and an event waits until its cause has been read. Of the places' next
 * events that wait for nothing, the earliest in world time comes first, then by place. It is worked out
 * from the records alone, so the same records give the same list, in whatever order they are handed in.
 * A cause that is in none of the records (it is hidden, or before where they begin) is not done for.
 */
export function readingOrder<E extends OrderedEvent>(records: readonly (readonly E[])[]): E[] {
  return readingOrderPrefix(records, new Set());
}

/** A visible cause beyond these windows still blocks its effect and everything behind it. */
export function readingOrderPrefix<E extends OrderedEvent>(
  records: readonly (readonly E[])[],
  laterCauses: ReadonlySet<string>,
): E[] {
  const places = records
    .filter((record) => record.length > 0)
    .map((record) => ({ id: record[0]!.partitionId as string, record, next: 0 }));
  const done = new Set<string>();
  const known = new Set<string>(laterCauses);
  for (const { id, record } of places)
    for (const [index, event] of record.entries()) {
      const before = record[index - 1];
      if (
        (event.partitionId as string) !== id ||
        (before !== undefined && before.partitionSequence >= event.partitionSequence) ||
        known.has(event.eventId)
      )
        throw new ReadingOrderError(`${event.eventId} is out of its place's order`);
      known.add(event.eventId);
    }
  type Place = (typeof places)[number];
  /** The places whose next event may be read, as a heap with the first to read on top. */
  const ready: Place[] = [];
  const before = (left: Place, right: Place): boolean => {
    const [a, b] = [left.record[left.next]!, right.record[right.next]!];
    return a.simulationTime === b.simulationTime
      ? compareUtf16(left.id, right.id) < 0
      : a.simulationTime < b.simulationTime;
  };
  const push = (place: Place) => {
    let at = ready.push(place) - 1;
    while (at > 0) {
      const parent = (at - 1) >> 1;
      if (!before(ready[at]!, ready[parent]!)) break;
      [ready[at], ready[parent]] = [ready[parent]!, ready[at]!];
      at = parent;
    }
  };
  const pop = (): Place | undefined => {
    const top = ready[0];
    const last = ready.pop();
    if (top === undefined || last === undefined || top === last) return top;
    ready[0] = last;
    for (let at = 0; ; ) {
      let least = at;
      for (const child of [2 * at + 1, 2 * at + 2])
        if (child < ready.length && before(ready[child]!, ready[least]!)) least = child;
      if (least === at) return top;
      [ready[at], ready[least]] = [ready[least]!, ready[at]!];
      at = least;
    }
  };
  /** The places whose next event waits for a cause, by that cause. */
  const waiting = new Map<string, Place[]>();
  const offer = (place: Place) => {
    const event = place.record[place.next];
    if (event === undefined) return;
    const cause = event.causationId as string | undefined;
    if (cause === undefined || !known.has(cause) || done.has(cause)) push(place);
    else waiting.set(cause, [...(waiting.get(cause) ?? []), place]);
  };
  for (const place of places) offer(place);
  const read: E[] = [];
  for (let place = pop(); place !== undefined; place = pop()) {
    const event = place.record[place.next]!;
    read.push(event);
    done.add(event.eventId);
    place.next += 1;
    offer(place);
    for (const other of waiting.get(event.eventId) ?? []) offer(other);
    waiting.delete(event.eventId);
  }
  if (laterCauses.size === 0 && read.length !== known.size)
    throw new ReadingOrderError("an event's cause comes after it in the records");
  return read;
}
