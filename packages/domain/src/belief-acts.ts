// package-export: *

import type { ObjectId } from "@clockgrove/contracts";
import { entitiesInside, entitiesNaming, findEntity, withEntities } from "./entity-list.js";
import type { WorldEntity } from "./world.js";

/** The acts a character does to a thing because of a belief about where the thing is. */
export const BELIEF_ACT_KINDS = Object.freeze(["look-for", "take-thing", "put-thing"] as const);
export type BeliefActKind = (typeof BELIEF_ACT_KINDS)[number];

export function isBeliefAct(kind: string | undefined): kind is BeliefActKind {
  return (BELIEF_ACT_KINDS as readonly (string | undefined)[]).includes(kind);
}

/** How each act can come out: `refused` is a thing or place that is there and will not have it. */
const OUTCOMES = Object.freeze({
  "look-for": ["found", "missing"],
  "take-thing": ["taken", "missing", "refused"],
  "put-thing": ["put", "missing", "refused"],
} as const satisfies Readonly<Record<BeliefActKind, readonly string[]>>);
export type BeliefActOutcome = (typeof OUTCOMES)[BeliefActKind][number];

export const THING_WANTS = Object.freeze(["look", "take", "put"] as const);

/** What the world's rules say one character wants done with one thing, once it believes where it is. */
export interface ThingWant {
  readonly actorId: ObjectId;
  readonly thingId: ObjectId;
  /** `look`: see for itself what it was told. `take`: have it. `put`: have it at `placeId`. */
  readonly want: (typeof THING_WANTS)[number];
  /** Exactly with `put`. */
  readonly placeId?: ObjectId;
  /** 1..10000 basis points: how much it is wanted, against the walk and the actor's needs. */
  readonly weight: number;
}

/**
 * A character carried out, or failed to carry out, an act on a thing at the place it believed the
 * thing to be. `beliefRef` is the belief revision that led to it.
 */
export type BeliefActEventData = Readonly<{
  type: "belief.acted";
  payload: Readonly<{
    actorId: ObjectId;
    act: BeliefActKind;
    /** The thing. */
    objectId: ObjectId;
    placeId: ObjectId;
    outcome: BeliefActOutcome;
    beliefRef: string;
    planId: string;
  }>;
}>;

/** Why a `belief.acted` payload cannot be applied to these entities, as the offending field. */
export function beliefActDisagreement(
  entities: readonly WorldEntity[],
  payload: BeliefActEventData["payload"],
): string | undefined {
  const find = (id: string) => findEntity(entities, id);
  if (find(payload.actorId)?.actor === undefined) return "actorId";
  const place = find(payload.placeId);
  if (place === undefined) return "placeId";
  if (!isBeliefAct(payload.act)) return "act";
  if (!(OUTCOMES[payload.act] as readonly string[]).includes(payload.outcome)) return "outcome";
  if (payload.outcome !== "taken" && payload.outcome !== "put") return undefined;
  const thing = find(payload.objectId);
  if (thing?.containment === undefined) return "objectId";
  if (payload.outcome === "put")
    return thing.containment.containerId !== payload.actorId
      ? "objectId"
      : place.containment === undefined
        ? "placeId"
        : undefined;
  return find(payload.actorId)?.containment === undefined ? "actorId" : undefined;
}

/**
 * The entities after the act. A take changes only what contains the thing, as every containment
 * change does; a put also stands the thing where its new place stands.
 */
export function applyBeliefAct(
  entities: readonly WorldEntity[],
  { actorId, objectId, placeId, outcome }: BeliefActEventData["payload"],
): readonly WorldEntity[] {
  if (outcome !== "taken" && outcome !== "put") return entities;
  const containerId = outcome === "taken" ? actorId : placeId;
  const thing = findEntity(entities, objectId)!;
  const { leftOnDeparture: _left, ...moved } = thing;
  const held = { ...moved, containment: { ...thing.containment!, containerId } };
  return withEntities(entities, [
    [
      objectId,
      outcome === "taken" ? held : standingAt(entities, held, findEntity(entities, placeId)!),
    ],
  ]);
}

/** What the dead held is put down where they lie; with `only`, that thing alone is, if held. */
export function releaseHeld(
  entities: readonly WorldEntity[],
  holder: WorldEntity,
  only?: ObjectId,
): readonly WorldEntity[] {
  const held = [...entitiesInside(entities, holder.objectId)]
    .filter((id) => only === undefined || id === only)
    .map((id) => findEntity(entities, id)!);
  if (held.length === 0) return entities;
  return withEntities(
    entities,
    held.map((entity) => {
      const { containerId: _held, ...containment } = entity.containment!;
      return [entity.objectId, standingAt(entities, { ...entity, containment }, holder)];
    }),
  );
}

/** The thing standing where `at` stands, unless someone is walking to where it stood. */
function standingAt(
  entities: readonly WorldEntity[],
  thing: WorldEntity,
  at: WorldEntity,
): WorldEntity {
  for (const id of entitiesNaming(entities, thing.objectId)) {
    const seeker = findEntity(entities, id)!;
    if (
      seeker.movement?.status === "active" &&
      seeker.selectedAction?.targetObjectId === thing.objectId
    )
      return thing;
  }
  const { locationId: _old, ...rest } = thing;
  return {
    ...rest,
    pose: at.pose,
    ...(at.locationId === undefined ? {} : { locationId: at.locationId }),
  };
}
