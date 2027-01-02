import {
  type BrowserScope,
  decodeBrowserScope,
  WORLD_FEED_CATEGORIES,
  type WorldFeedItem,
} from "./browser-protocol.js";
import { decodeOpaqueId } from "./ids.js";
import { decodeFeedSummary } from "./scene-interactions.js";
import {
  array,
  ContractDecodeError,
  exactKeys,
  literal,
  literalVersion,
  record,
  string,
} from "./validation.js";

/** An observer's request for one in-world day's material public feed. `day` is 1-based, as `WorldClock.day`. */
export interface WorldDayFeedRequest extends BrowserScope {
  readonly version: 1;
  readonly day: string;
}
/** One in-world day's ranked material feed, as the live `WorldStatus.feed` ranks it. */
export interface WorldDayFeed extends BrowserScope {
  readonly version: 1;
  readonly privacyClass: "public_scene";
  readonly revision: string;
  readonly day: string;
  readonly dayLengthMs: string;
  readonly feed: readonly WorldFeedItem[];
}

const SCOPE_KEYS = ["tenantId", "worldId", "timelineId", "spaceId"] as const;

function decimal(value: unknown, path: string, positive: boolean): string {
  const result = string(value, path);
  if (!(positive ? /^[1-9][0-9]*$/u : /^(?:0|[1-9][0-9]*)$/u).test(result))
    throw new ContractDecodeError(path, `expected ${positive ? "positive" : "unsigned"} decimal`);
  return result;
}
function scopeOf(v: Record<string, unknown>): BrowserScope {
  return decodeBrowserScope({
    tenantId: v.tenantId,
    worldId: v.worldId,
    timelineId: v.timelineId,
    spaceId: v.spaceId,
  });
}

export function decodeWorldDayFeedRequest(value: unknown): WorldDayFeedRequest {
  const v = record(value, "dayFeedRequest");
  exactKeys(v, ["version", ...SCOPE_KEYS, "day"], [], "dayFeedRequest");
  literalVersion(v.version, 1, "dayFeedRequest.version");
  return { ...scopeOf(v), version: 1, day: decimal(v.day, "dayFeedRequest.day", true) };
}

export function decodeWorldDayFeed(value: unknown): WorldDayFeed {
  const v = record(value, "dayFeed");
  exactKeys(
    v,
    ["version", "privacyClass", ...SCOPE_KEYS, "revision", "day", "dayLengthMs", "feed"],
    [],
    "dayFeed",
  );
  literalVersion(v.version, 1, "dayFeed.version");
  const scope = scopeOf(v);
  const day = decimal(v.day, "dayFeed.day", true);
  const dayLengthMs = decimal(v.dayLengthMs, "dayFeed.dayLengthMs", true);
  const end = BigInt(day) * BigInt(dayLengthMs);
  const start = end - BigInt(dayLengthMs);
  return {
    ...scope,
    version: 1,
    privacyClass: literal(v.privacyClass, ["public_scene"], "dayFeed.privacyClass"),
    revision: decimal(v.revision, "dayFeed.revision", false),
    day,
    dayLengthMs,
    feed: array(v.feed, "dayFeed.feed", (item, path) => {
      const { category, objectId, ...summary } = record(item, path);
      const feed = decodeFeedSummary(summary, path);
      if (feed.simTimeMs < start || feed.simTimeMs >= end)
        throw new ContractDecodeError(`${path}.simTimeMs`, "item outside the day");
      return {
        ...feed,
        category: literal(category, WORLD_FEED_CATEGORIES, `${path}.category`),
        objectId:
          objectId === null ? null : decodeOpaqueId(objectId, "ObjectId", `${path}.objectId`),
      };
    }),
  };
}

export function encodeWorldDayFeed(value: WorldDayFeed): Record<string, unknown> {
  return {
    ...value,
    feed: value.feed.map((item) => ({ ...item, simTimeMs: item.simTimeMs.toString() })),
  };
}
