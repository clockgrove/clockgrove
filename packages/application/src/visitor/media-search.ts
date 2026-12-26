import type { ObjectId, SpaceId } from "@clockgrove/contracts";
import {
  type MobilityState,
  type VisitorMap,
  type VisitorObserver,
  visibleVisitorMedia,
} from "@clockgrove/kernel";

/** A fresh world read for the authenticated guest. Only the author can open world scope. */
export interface MediaSearchView {
  readonly policy: VisitorMap;
  readonly current: MobilityState;
  readonly visitor: VisitorObserver;
  readonly room: SpaceId;
  readonly searchEveryRoom?: boolean;
}

/** The adapter scopes all requests to one world, even when filtering by object id. */
export interface MediaRankRequest {
  readonly words: string;
  readonly filter: { readonly ids: readonly ObjectId[] } | { readonly rooms: readonly SpaceId[] };
  readonly limit: number;
  readonly cursor?: string;
}

/** Only ranking and passage coordinates cross back from the index. */
export interface MediaRankPage {
  readonly hits: readonly {
    readonly objectId: string;
    readonly time?: { readonly startMs: number; readonly endMs: number };
  }[];
  readonly nextCursor?: string;
}

interface Candidate {
  readonly objectId: ObjectId;
  readonly spaceId: SpaceId;
  readonly kind: "photograph" | "recording";
  readonly time?: { readonly startMs: number; readonly endMs: number };
}

// #1936 sets the id cutoff. Offer the top ten as in its recall measurements.
// Allow enough pages to get past a whole id window of stale hits, even with a bad cursor.
const ID_LIMIT = 256;
const PAGE_SIZE = 10;
const PAGE_LIMIT = Math.ceil((ID_LIMIT + 1) / PAGE_SIZE);

function eligible(view: MediaSearchView, everyRoom: boolean) {
  // Looking for the physical object takes light even if playing it would not.
  const brought = (view.policy.brought ?? []).map((item) =>
    item.media ? { ...item, media: { ...item.media, needsLight: true } } : item,
  );
  const ids = new Set(brought.map((item) => item.id));
  const visible = visibleVisitorMedia(
    { ...view.policy, brought },
    view.current,
    view.visitor,
    everyRoom ? "world" : { room: view.room },
  );
  const candidates = new Map<string, Candidate>();
  for (const { objectId, spaceId, kind } of visible) {
    if (kind !== "film" && ids.has(objectId)) candidates.set(objectId, { objectId, spaceId, kind });
  }
  return candidates;
}

function matches(candidates: readonly Candidate[]) {
  return {
    status: "ok",
    message: candidates.length
      ? "These might match, best matches first."
      : "Nothing matched. Try adding a detail.",
    candidates,
  } as const;
}

/**
 * Bind both reads and ranking to the caller's world and timeline. Read a new snapshot after
 * each provider wait, outside the initial transaction. A departed guest has no view.
 */
export async function searchVisitorMedia(
  words: string,
  read: () => Promise<MediaSearchView | null>,
  rank: (request: MediaRankRequest) => Promise<MediaRankPage>,
) {
  const initial = await read();
  if (!initial) return matches([]);
  const everyRoom = initial.searchEveryRoom === true;
  const allowed = eligible(initial, everyRoom);
  if (!allowed.size) return matches([]);
  const items = [...allowed.values()];
  const filter =
    allowed.size <= ID_LIMIT
      ? { ids: items.map(({ objectId }) => objectId) }
      : { rooms: [...new Set(items.map(({ spaceId }) => spaceId))] };
  const ranked = new Map<string, MediaRankPage["hits"][number]>();
  let cursor: string | undefined;
  for (let page = 1; ; page++) {
    let result: MediaRankPage;
    try {
      result = await rank({ words, filter, limit: PAGE_SIZE, ...(cursor && { cursor }) });
    } catch {
      return {
        status: "unavailable",
        message: "Media search is unavailable. Try again later.",
      } as const;
    }
    for (const hit of result.hits) {
      if (allowed.has(hit.objectId) && !ranked.has(hit.objectId)) ranked.set(hit.objectId, hit);
    }

    const latest = await read();
    if (!latest || latest.visitor.personaId !== initial.visitor.personaId) return matches([]);
    const visible = eligible(latest, everyRoom && latest.searchEveryRoom === true);
    const candidates: Candidate[] = [];
    for (const { objectId, time } of ranked.values()) {
      const item = visible.get(objectId);
      if (!item) continue;
      if (item.kind === "recording" && time) {
        const { startMs, endMs } = time;
        if (
          Number.isSafeInteger(startMs) &&
          Number.isSafeInteger(endMs) &&
          startMs >= 0 &&
          endMs > startMs
        ) {
          candidates.push({ ...item, time: { startMs, endMs } });
          continue;
        }
      }
      candidates.push(item);
    }
    cursor = result.nextCursor;
    if (candidates.length >= PAGE_SIZE || !cursor || page === PAGE_LIMIT)
      return matches(candidates.slice(0, PAGE_SIZE));
  }
}
