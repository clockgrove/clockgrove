// package-export: *

import type { WorldFeedCategory } from "@clockgrove/contracts";
import { SECTION_EVENTS } from "../section-list.js";
import type { CoreWorldEvent, WorldEvent } from "../world.js";
import { BY_ATTRIBUTION, declare, type WorldEventDeclaration } from "./declaration.js";

export type { WorldEventDeclaration, WorldEventRolePath } from "./declaration.js";

export interface VersionedDefinition {
  readonly type: string;
  readonly version: number;
}

/**
 * The world event vocabulary. Exhaustive by construction: adding a WorldEvent type without its
 * declaration here fails to compile. Each version is the type's current version, the only one the
 * reducers accept. Every check that asks who acted, what was acted on or whether an event is bookkeeping reads this table.
 */
const CORE_EVENT_VOCABULARY: Readonly<
  Record<CoreWorldEvent["type"], Omit<WorldEventDeclaration, "type">>
> = {
  "component.authored": declare(1, BY_ATTRIBUTION, ["payload", "objectId"], null),
  "portal.authored": declare(1, BY_ATTRIBUTION, ["payload", "objectId"], null),
  "entity.retyped": declare(1, BY_ATTRIBUTION, ["payload", "object", "objectId"], null),
  "entity.relocated": declare(1, BY_ATTRIBUTION, ["payload", "objectId"], null),
  "rule.authored": declare(1, BY_ATTRIBUTION, null, null),
  "space.authored": declare(1, BY_ATTRIBUTION, null, null),
  "resource.purchase-granted": declare(1, null, ["payload", "objectId"], null),
  "resource.purchase-refunded": declare(1, null, ["payload", "objectId"], null),
  "object.settled": declare(1, BY_ATTRIBUTION, ["payload", "objectId"], null),
  "needs.changed": declare(1, null, ["payload", "objectId"], { quantities: [] }),
  /** Version 2: emitted only for a material decision; version 1 was emitted for every one. */
  "routine.selected": declare(
    2,
    ["payload", "objectId"],
    ["payload", "action", "targetObjectId"],
    null,
  ),
  "time.advanced": declare(1, null, null, { quantities: [] }),
  "weather.changed": declare(1, null, null, null),
  "social.waited": declare(1, BY_ATTRIBUTION, null, null),
  "social.refused": declare(1, BY_ATTRIBUTION, ["payload", "guideId"], null),
  "social.lead-offered": declare(1, BY_ATTRIBUTION, ["payload", "recipientId"], null),
  "social.lead-followed": declare(1, BY_ATTRIBUTION, ["payload", "guideId"], null),
  "social.demonstrated": declare(1, BY_ATTRIBUTION, ["payload", "objectId"], null),
  "social.taught": declare(1, BY_ATTRIBUTION, ["payload", "recipientId"], null),
  "social.told": declare(1, BY_ATTRIBUTION, ["payload", "recipientId"], null),
  "object.created": declare(1, BY_ATTRIBUTION, ["payload", "object", "objectId"], null),
  "object.retired": declare(1, BY_ATTRIBUTION, ["payload", "objectId"], null),
  "object.restored": declare(1, BY_ATTRIBUTION, ["payload", "objectId"], null),
  /** The contained object and its container (the destination of a transfer), as before #365. */
  "containment.put": declare(1, ["payload", "objectId"], ["payload", "containerId"], null),
  "containment.removed": declare(1, ["payload", "objectId"], ["payload", "containerId"], null),
  "containment.transferred": declare(
    1,
    ["payload", "objectId"],
    ["payload", "toContainerId"],
    null,
  ),
  /** Who acted on a belief and the place it acted at; the thing is the payload's `objectId`. */
  "belief.acted": declare(1, ["payload", "actorId"], ["payload", "placeId"], null),
  "resource.offered": declare(1, BY_ATTRIBUTION, ["payload", "objectId"], null),
  /** The eater is the optional `consumerId`; a consumption that names none has no actor. */
  "resource.consumed": declare(1, ["payload", "consumerId"], ["payload", "objectId"], null),
  "resource.transferred": declare(1, ["payload", "fromObjectId"], ["payload", "toObjectId"], null),
  "movement.started": declare(1, ["payload", "objectId"], null, null),
  "movement.region-entered": declare(1, ["payload", "objectId"], null, null),
  "movement.region-exited": declare(1, ["payload", "objectId"], null, null),
  "movement.region-remained": declare(1, ["payload", "objectId"], null, null),
  "movement.portal-crossed": declare(1, ["payload", "objectId"], ["payload", "portalId"], null),
  "movement.interrupted": declare(1, ["payload", "objectId"], null, null),
  "movement.replanned": declare(1, ["payload", "objectId"], null, null),
  "movement.completed": declare(1, ["payload", "objectId"], null, null),
  "portal.opened": declare(1, BY_ATTRIBUTION, ["payload", "portalId"], null),
  "portal.closed": declare(1, BY_ATTRIBUTION, ["payload", "portalId"], null),
  "location.changed": declare(1, ["payload", "objectId"], ["payload", "locationId"], null),
  "needs.relieved": declare(1, ["payload", "objectId"], ["payload", "sourceObjectId"], null),
};

const WORLD_EVENT_VOCABULARY = {
  ...CORE_EVENT_VOCABULARY,
  ...Object.fromEntries(
    Object.entries(SECTION_EVENTS).map(([type, { feed: _feed, ...declaration }]) => [
      type,
      declaration,
    ]),
  ),
} as Readonly<Record<WorldEvent["type"], Omit<WorldEventDeclaration, "type">>>;

const WORLD_EVENT_VERSIONS: Readonly<Record<WorldEvent["type"], WorldEvent["schemaVersion"]>> =
  Object.fromEntries(
    (Object.entries(WORLD_EVENT_VOCABULARY) as [string, Omit<WorldEventDeclaration, "type">][]).map(
      ([type, entry]) => [type, entry.version],
    ),
  ) as Record<WorldEvent["type"], WorldEvent["schemaVersion"]>;

/**
 * Exhaustive by construction: each world event type's feed category, or null when it is not
 * feed-worthy. The world, not the observer, decides what appears in the material feed.
 */
const CORE_EVENT_FEED: Readonly<Record<CoreWorldEvent["type"], WorldFeedCategory | null>> = {
  "component.authored": null,
  "portal.authored": null,
  "entity.retyped": null,
  "entity.relocated": null,
  "rule.authored": null,
  "space.authored": null,
  "resource.purchase-granted": "resource",
  "resource.purchase-refunded": "resource",
  "needs.changed": null,
  "routine.selected": "routine",
  "time.advanced": null,
  "weather.changed": "weather",
  "object.created": "object",
  "object.settled": null,
  "object.retired": null,
  "object.restored": null,
  "containment.put": null,
  "containment.removed": null,
  "containment.transferred": null,
  "belief.acted": null,
  "resource.offered": "resource",
  "resource.consumed": "resource",
  "resource.transferred": "resource",
  "social.told": null,
  "social.taught": null,
  "social.waited": null,
  "social.refused": null,
  "social.lead-offered": null,
  "social.lead-followed": null,
  "social.demonstrated": null,
  "movement.started": null,
  "movement.region-entered": null,
  "movement.region-exited": null,
  "movement.region-remained": null,
  "movement.portal-crossed": "movement",
  "movement.interrupted": null,
  "movement.replanned": null,
  "movement.completed": "movement",
  "portal.opened": "portal",
  "portal.closed": "portal",
  "location.changed": null,
  "needs.relieved": null,
};

const WORLD_EVENT_FEED = {
  ...CORE_EVENT_FEED,
  ...Object.fromEntries(
    Object.entries(SECTION_EVENTS).map(([type, { feed = null }]) => [type, feed]),
  ),
} as Readonly<Record<WorldEvent["type"], WorldFeedCategory | null>>;

/** The feed category of a world event type, or `undefined` when it is unknown or not feed-worthy. */
export function worldEventFeedCategory(type: string): WorldFeedCategory | undefined {
  if (!Object.hasOwn(WORLD_EVENT_FEED, type)) return undefined;
  return WORLD_EVENT_FEED[type as WorldEvent["type"]] ?? undefined;
}

/** The feed-worthy world event types, in UTF-16 order. */
export const WORLD_FEED_EVENT_TYPES: readonly string[] = Object.freeze(
  Object.keys(WORLD_EVENT_FEED)
    .filter((type) => worldEventFeedCategory(type) !== undefined)
    .sort(),
);

/**
 * The world event types that record an actor's own decision (`payload.objectId` is the actor):
 * `routine.selected` carries the choice of utility, compiled policy or a decision point alike.
 */
const WORLD_DECISION_EVENTS: ReadonlySet<WorldEvent["type"]> = new Set(["routine.selected"]);

/** Whether a world event type records an actor's own decision. */
export function isWorldDecisionEvent(type: string): boolean {
  return (WORLD_DECISION_EVENTS as ReadonlySet<string>).has(type);
}

/** The current schema version of a world event type, or `undefined` for an unknown type. */
export function worldEventVersion(type: string): number | undefined {
  return Object.hasOwn(WORLD_EVENT_VERSIONS, type)
    ? WORLD_EVENT_VERSIONS[type as WorldEvent["type"]]
    : undefined;
}

/** Registered semantic world events at their current schema versions. */
export const WORLD_EVENT_DEFINITIONS: readonly VersionedDefinition[] = Object.freeze(
  Object.entries(WORLD_EVENT_VERSIONS).map(([type, version]) => Object.freeze({ type, version })),
);

/** Every world event type's declaration: version, roles and whether it is integration bookkeeping. */
export const WORLD_EVENT_DECLARATIONS: readonly WorldEventDeclaration[] = Object.freeze(
  (Object.entries(WORLD_EVENT_VOCABULARY) as [string, Omit<WorldEventDeclaration, "type">][]).map(
    ([type, entry]) => Object.freeze({ type, ...entry }),
  ),
);

/** The declaration of a world event type, or `undefined` for a type outside the vocabulary. */
export function worldEventDeclaration(type: string): WorldEventDeclaration | undefined {
  return Object.hasOwn(WORLD_EVENT_VOCABULARY, type)
    ? { type, ...WORLD_EVENT_VOCABULARY[type as WorldEvent["type"]] }
    : undefined;
}

/** Whether a type is declared integration bookkeeping; a type outside the vocabulary is not. */
export function isIntegrationEventType(type: string): boolean {
  return worldEventDeclaration(type)?.integration != null;
}

/**
 * Whether an event is a material change: anything but integration bookkeeping, and an integration
 * event whose declared quantities are not all zero. A type outside the vocabulary is material.
 */
export function materialWorldEvent(event: {
  readonly type: unknown;
  readonly payload: unknown;
}): boolean {
  if (typeof event.type !== "string") return true;
  const integration = worldEventDeclaration(event.type)?.integration;
  if (integration == null) return true;
  const payload = event.payload;
  const field = (key: string): unknown =>
    typeof payload === "object" && payload !== null
      ? (payload as Readonly<Record<string, unknown>>)[key]
      : undefined;
  return integration.quantities.some((key) => {
    const value = field(key);
    return value !== 0 && value !== 0n;
  });
}

/**
 * The object id playing `role` in an event, read through its type's declaration: null when the type
 * declares no such role or the event does not carry a non-empty string there.
 */
export function worldEventRole(
  event: { readonly type: unknown; readonly payload: unknown; readonly attribution?: unknown },
  role: "actor" | "target",
): string | null {
  if (typeof event.type !== "string") return null;
  const path = worldEventDeclaration(event.type)?.[role];
  if (path == null) return null;
  let value: unknown = path[0] === "payload" ? event.payload : event.attribution;
  for (const key of path.slice(1))
    value =
      typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as Readonly<Record<string, unknown>>)[key]
        : undefined;
  return typeof value === "string" && value.length > 0 ? value : null;
}
