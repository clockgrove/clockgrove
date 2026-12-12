import {
  type BrowserScope,
  decodeBrowserScope,
  WORLD_FEED_CATEGORIES,
  type WorldFeedItem,
} from "./browser-protocol.js";
import { decodeOpaqueId, type EventId } from "./ids.js";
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

/** Recorded source scope opens the same event in Why or flashback. */
export interface SummarySource extends BrowserScope {
  readonly eventId: EventId;
}
export interface WorldAwaySummary extends BrowserScope {
  readonly version: 1;
  readonly privacyClass: "public_scene";
  readonly label: "Summary of events";
  readonly method: "deterministic-grouping";
  readonly fromSimulationTime: string;
  readonly toSimulationTime: string;
  readonly readThroughEventId: EventId | null;
  readonly nextAfterEventId?: EventId;
  readonly items: readonly (WorldFeedItem & { readonly sources: readonly SummarySource[] })[];
}

function decimal(value: unknown, path: string): string {
  const result = string(value, path);
  if (!/^(?:0|[1-9][0-9]*)$/u.test(result))
    throw new ContractDecodeError(path, "expected unsigned decimal");
  return result;
}
export function decodeWorldAwaySummary(value: unknown): WorldAwaySummary {
  const v = record(value, "summary");
  exactKeys(
    v,
    [
      "version",
      "privacyClass",
      "tenantId",
      "worldId",
      "timelineId",
      "spaceId",
      "label",
      "method",
      "fromSimulationTime",
      "toSimulationTime",
      "readThroughEventId",
      "items",
    ],
    ["nextAfterEventId"],
    "summary",
  );
  literalVersion(v.version, 1, "summary.version");
  const scope = decodeBrowserScope({
    tenantId: v.tenantId,
    worldId: v.worldId,
    timelineId: v.timelineId,
    spaceId: v.spaceId,
  });
  const fromSimulationTime = decimal(v.fromSimulationTime, "summary.fromSimulationTime");
  const toSimulationTime = decimal(v.toSimulationTime, "summary.toSimulationTime");
  if (BigInt(fromSimulationTime) > BigInt(toSimulationTime))
    throw new ContractDecodeError("summary", "reversed interval");
  return {
    ...scope,
    version: 1,
    privacyClass: literal(v.privacyClass, ["public_scene"], "summary.privacyClass"),
    label: literal(v.label, ["Summary of events"], "summary.label"),
    method: literal(v.method, ["deterministic-grouping"], "summary.method"),
    fromSimulationTime,
    toSimulationTime,
    readThroughEventId:
      v.readThroughEventId === null
        ? null
        : decodeOpaqueId(v.readThroughEventId, "EventId", "summary.readThroughEventId"),
    ...(v.nextAfterEventId === undefined
      ? {}
      : {
          nextAfterEventId: decodeOpaqueId(
            v.nextAfterEventId,
            "EventId",
            "summary.nextAfterEventId",
          ),
        }),
    items: array(v.items, "summary.items", (item, path) => {
      const { sources, category, objectId, ...summary } = record(item, path);
      const feed = decodeFeedSummary(summary, path);
      const cited = array(sources, `${path}.sources`, (source, sourcePath) => {
        const row = record(source, sourcePath);
        exactKeys(row, ["tenantId", "worldId", "timelineId", "spaceId", "eventId"], [], sourcePath);
        const sourceScope = decodeBrowserScope({
          tenantId: row.tenantId,
          worldId: row.worldId,
          timelineId: row.timelineId,
          spaceId: row.spaceId,
        });
        if (
          sourceScope.tenantId !== scope.tenantId ||
          sourceScope.worldId !== scope.worldId ||
          sourceScope.timelineId !== scope.timelineId
        )
          throw new ContractDecodeError(sourcePath, "source outside summary");
        return {
          ...sourceScope,
          eventId: decodeOpaqueId(row.eventId, "EventId", `${sourcePath}.eventId`),
        };
      });
      if (
        cited.length === 0 ||
        cited.length !== feed.sourceEventIds.length ||
        cited.some((source, index) => source.eventId !== feed.sourceEventIds[index])
      )
        throw new ContractDecodeError(path, "source citations disagree");
      return {
        ...feed,
        category: literal(category, WORLD_FEED_CATEGORIES, `${path}.category`),
        objectId:
          objectId === null ? null : decodeOpaqueId(objectId, "ObjectId", `${path}.objectId`),
        sources: cited,
      };
    }),
  };
}
export function encodeWorldAwaySummary(value: WorldAwaySummary): Record<string, unknown> {
  return {
    ...value,
    items: value.items.map((item) => ({ ...item, simTimeMs: item.simTimeMs.toString() })),
  };
}
