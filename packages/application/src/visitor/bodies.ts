import {
  type AttributionEnvelope,
  decodeOpaqueId,
  type EventId,
  type ObjectId,
} from "@clockgrove/contracts";
import {
  DomainValidationError,
  type Holder,
  type VisitorIdentity,
  type WorldState,
} from "@clockgrove/domain";
import {
  isBroughtObjectId,
  type Possession,
  placeBody,
  recordDiscovery,
  recordFlame,
  recordHolder,
  sensesOf,
  visitorsOf,
  type WorldVisitors,
} from "@clockgrove/kernel";
import { PartitionStateIntegrityError } from "../partition-state.js";
import type { VisitorFactEvent } from "./family.js";
import { decodeVisitorSense } from "./senses.js";
import { decodeVisitorTransition } from "./transitions.js";

/** The visitor a recorded event is of. */
export function visitorOf(
  attribution:
    | Pick<AttributionEnvelope, "principalId" | "worldMembershipId" | "personaId">
    | undefined,
): VisitorIdentity {
  return {
    principalId: decodeOpaqueId(attribution?.principalId, "PrincipalId"),
    worldMembershipId: decodeOpaqueId(attribution?.worldMembershipId, "WorldMembershipId"),
    personaId: decodeOpaqueId(attribution?.personaId, "WorldPersonaId"),
  };
}

/** What a recorded event names that the state must hold: anything else is a corrupt journal. */
function recorded(apply: () => WorldState): WorldState {
  try {
    return apply();
  } catch (error) {
    if (error instanceof DomainValidationError)
      throw new PartitionStateIntegrityError("malformed-document");
    throw error;
  }
}

/** `VisitorTransition`: the visitor stands where they joined, or where the exit led. */
export const transitionFacts = (state: WorldState, event: VisitorFactEvent) =>
  recorded(() =>
    placeBody(
      state,
      visitorOf(event.attribution),
      decodeVisitorTransition(event),
      decodeOpaqueId(event.eventId, "EventId") as EventId,
    ),
  );

/** `visitor.sense`: the visitor found a hidden thing, or a thing was lit or put out. */
export const senseFacts = (state: WorldState, event: VisitorFactEvent) =>
  recorded(() => {
    const fact = decodeVisitorSense(event);
    return fact.kind === "discovered"
      ? recordDiscovery(state, visitorOf(event.attribution), fact.objectId)
      : recordFlame(state, fact.objectId, fact.burning);
  });

/** A thing came into `holder`'s hands or, for `null`, left whoever had it. */
export const holderFacts = (state: WorldState, objectId: ObjectId, holder: Holder | null) =>
  recorded(() => recordHolder(state, objectId, holder));

type Brought = readonly { readonly objectId: string }[];

/**
 * `held` without the things withdrawn since: a branch keeps what its cut held, but a deleted photo or
 * recording is gone from its past too. `brought` lists the ones that are not.
 */
export function heldHere(held: readonly Possession[], brought: Brought): readonly Possession[] {
  if (!held.some(({ objectId }) => isBroughtObjectId(objectId))) return held;
  const kept = new Set(brought.map(({ objectId }) => objectId));
  return held.filter(({ objectId }) => !isBroughtObjectId(objectId) || kept.has(objectId));
}

/**
 * What the world's state says of a visitor and what is around them: where they are, what they know,
 * who else stands in their room, and who holds the things of `state` or anything the visitor has.
 */
export function visitorView(
  state: WorldState,
  visitor: VisitorIdentity,
  brought: Brought,
  visitors: WorldVisitors = visitorsOf(state),
) {
  const body = visitors.body(visitor);
  const held = new Map(
    [...visitorsOf(state).held(), ...visitors.heldBy([visitor.personaId])].map((one) => [
      one.objectId,
      one,
    ]),
  );
  return {
    body,
    senses: sensesOf(visitors, visitor),
    beside:
      body === undefined
        ? []
        : visitors.standing(body.spaceId).filter(({ personaId }) => personaId !== body.personaId),
    possessions: heldHere(
      [...held.values()].sort((a, b) => (a.objectId < b.objectId ? -1 : 1)),
      brought,
    ),
  };
}

export type VisitorView = ReturnType<typeof visitorView>;
