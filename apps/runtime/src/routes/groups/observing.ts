import {
  ContractDecodeError,
  decodeEntitySelectionRequest,
  decodeObservationRequest,
  decodeOpaqueId,
  decodeWorldDayFeedRequest,
  encodeWorldAwaySummary,
  encodeWorldDayFeed,
  encodeWorldStatus,
} from "@clockgrove/contracts";
import { OBSERVE_GRANT } from "../../inspector.js";
import { type GrantRight, type RouteGroup, type RouteServer, route } from "../group.js";
import {
  jsonResponse,
  type RequestNote,
  readBoundedJson,
  readMetadata,
  refusal,
} from "../requests.js";

declare module "../group.js" {
  interface RouteGroups {
    observing: true;
  }
}

/** What an observer reads of a space: its scene, one entity, its clock, ecology and feeds. */
export const observingRoutes: RouteGroup<"observing"> = {
  id: "observing",
  routes: [
    route({
      path: "/v1/runtime/scene",
      logs: "scene_observation_answered",
      right: { grant: OBSERVE_GRANT, access: "read" },
      handle: (server, request, note, right) => observeScene(server, request, note, right, "scene"),
    }),
    route({
      path: "/v1/runtime/entity",
      logs: "scene_observation_answered",
      right: { grant: OBSERVE_GRANT, access: "read" },
      handle: (server, request, note, right) =>
        observeScene(server, request, note, right, "entity"),
    }),
    route({
      path: "/v1/runtime/structural-relationships",
      logs: "scene_observation_answered",
      right: { grant: OBSERVE_GRANT, access: "read" },
      handle: (server, request, note, right) =>
        observeScene(server, request, note, right, "relationships"),
    }),
    route({
      path: "/v1/runtime/ecology",
      logs: "scene_observation_answered",
      right: { grant: OBSERVE_GRANT, access: "read" },
      handle: (server, request, note, right) =>
        observeScene(server, request, note, right, "ecology"),
    }),
    route({
      path: "/v1/runtime/world-status",
      logs: "scene_observation_answered",
      right: { grant: OBSERVE_GRANT, access: "read" },
      handle: (server, request, note, right) =>
        observeScene(server, request, note, right, "status"),
    }),
    route({
      path: "/v1/runtime/world-day-feed",
      logs: "scene_observation_answered",
      right: { grant: OBSERVE_GRANT, access: "read" },
      handle: (server, request, note, right) =>
        observeScene(server, request, note, right, "day-feed"),
    }),
    route({
      path: "/v1/runtime/away-summary",
      logs: "scene_observation_answered",
      right: { grant: OBSERVE_GRANT, access: "read" },
      handle: (server, request, note, right) =>
        observeScene(server, request, note, right, "summary"),
    }),
    route({
      path: "/v1/runtime/away-summary/read",
      logs: "scene_observation_answered",
      right: { grant: OBSERVE_GRANT, access: "read" },
      handle: (server, request, note, right) =>
        observeScene(server, request, note, right, "summary-read"),
    }),
  ],
};

/**
 * A scene, entity or clock-and-feed read under the observe grant. A read has request
 * correlation, never a synthetic canonical command identity.
 */
async function observeScene(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
  kind:
    | "scene"
    | "entity"
    | "status"
    | "day-feed"
    | "ecology"
    | "relationships"
    | "summary"
    | "summary-read",
): Promise<Response> {
  try {
    const identified = await server.authenticator.identify(request.clone());
    const value: unknown = await readBoundedJson(request);
    const selected = kind === "entity" ? decodeEntitySelectionRequest(value) : undefined;
    let day: bigint | undefined;
    let readThroughEventId: import("@clockgrove/contracts").EventId | undefined;
    let afterEventId: import("@clockgrove/contracts").EventId | undefined;
    let observationValue = value;
    if (
      (kind === "summary" || kind === "summary-read") &&
      typeof value === "object" &&
      value !== null &&
      "afterEventId" in value
    ) {
      const { afterEventId: continuation, ...rest } = value;
      afterEventId = decodeOpaqueId(continuation, "EventId", "summary.afterEventId");
      observationValue = rest;
    }
    if (kind === "summary-read") {
      if (
        typeof observationValue !== "object" ||
        observationValue === null ||
        !("readThroughEventId" in observationValue)
      )
        throw new ContractDecodeError("summary.readThroughEventId", "required");
      const { readThroughEventId: receipt, ...rest } = observationValue;
      readThroughEventId = decodeOpaqueId(receipt, "EventId", "summary.readThroughEventId");
      observationValue = rest;
    }
    if (kind === "day-feed") {
      const { day: requested, version: _version, ...rest } = decodeWorldDayFeedRequest(value);
      day = BigInt(requested);
      observationValue = { version: 1, ...rest };
    }
    const scope = selected ?? decodeObservationRequest(observationValue);
    const metadata = readMetadata(identified.correlationHeader);
    note.ids = { ...scope, ...metadata };
    const context = await server.authenticator.authorize(
      identified,
      metadata,
      right.grant,
      right.access,
    );
    note.authorization = "authorized";
    const reader = server.bindings.observation;
    if (reader === undefined) return refusal(note, "inspector_unavailable", 503);
    const scene =
      kind === "summary" || kind === "summary-read"
        ? await reader
            .summary?.(scope, context, readThroughEventId, afterEventId)
            .then(encodeWorldAwaySummary)
        : selected !== undefined
          ? await reader.select?.(selected, context)
          : kind === "relationships"
            ? await reader.structuralRelationships?.(scope, context)
            : kind === "ecology"
              ? await reader.ecology?.(scope, context)
              : kind === "status"
                ? await reader.status?.(scope, context).then(encodeWorldStatus)
                : kind === "day-feed" && day !== undefined
                  ? await reader.dayFeed?.(scope, day, context).then(encodeWorldDayFeed)
                  : await reader.observe(scope, context);
    if (scene === undefined) return refusal(note, "inspector_unavailable", 503);
    await server.bindings.privateWorlds?.read?.(context);
    note.outcome = "read";
    return jsonResponse(scene);
  } catch (error) {
    return server.observationRefusal(note, error);
  }
}
