import { sha256Hex } from "@clockgrove/kernel";

// Journal keys can encode rooms, actions and private hearing positions.
const encoder = new TextEncoder();
export function guestCitation(id: string) {
  return "perceived:" + sha256Hex(encoder.encode(id));
}

// Players can also cite the original id from their own action receipt.
export function citationOf(id: string) {
  return /^perceived:[a-f0-9]{64}$/u.test(id) ? id : guestCitation(id);
}

// Keep journal keys through internal turn rendering so media withdrawal can find its sources.
export const turnReads = new WeakSet<Request>();

export function citeItems(items: Record<string, unknown>[]) {
  return items.map((item) =>
    Array.isArray(item.eventIds) ? { ...item, eventIds: item.eventIds.map(guestCitation) } : item,
  );
}

export function openedEvents<T extends { eventId?: unknown }>(ids: readonly string[], events: T[]) {
  const known = new Set(events.map((event) => event.eventId));
  const unknownEventIndexes = ids.flatMap((id, index) =>
    known.has(citationOf(id)) ? [] : [index],
  );
  return { events, ...(unknownEventIndexes.length && { unknown: true, unknownEventIndexes }) };
}
