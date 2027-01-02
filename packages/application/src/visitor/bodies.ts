import {
  type AttributionEnvelope,
  decodeOpaqueId,
  type EventId,
  type ObjectId,
  type SpaceId,
} from "@clockgrove/contracts";
import {
  applyHoldingFact,
  applyOwnershipPass,
  applySealedFact,
  assignedStartOf,
  createWorldState,
  DomainValidationError,
  decodeHoldingFact,
  type Holder,
  leaveTracks,
  type OwnershipPass,
  quoteChangesOf,
  remainingHolds,
  sealedFactOf,
  type VisitorIdentity,
  type WorldEvent,
  type WorldState,
  withPrivateHoldings,
} from "@clockgrove/domain";
import {
  actingAs,
  actingHolder,
  applyPlayerStart,
  emptyVisitorSenses,
  type Possession,
  placeBody,
  recordCover,
  recordDiscovery,
  recordFelt,
  recordFlame,
  recordHolder,
  replayHarm,
  sensesOf,
  standingIn,
  visitorsOf,
  type WorldVisitors,
} from "@clockgrove/kernel";
import { PartitionStateIntegrityError } from "../partition-state.js";
import { activityFacts } from "./activity.js";
import { decodeStayEnded, endStay } from "./ending.js";
import type { VisitorFactEvent } from "./family.js";
import { isRecord } from "./reading.js";
import { decodeVisitorSense } from "./senses.js";
import { decodeVisitorTransition } from "./transitions.js";

/** Present a character's hands to visitor rules without borrowing a namesake visitor's things. */
export function characterHands(
  state: WorldState,
  possessions: readonly Possession[],
  actorId: ObjectId,
) {
  return actingAs(
    {
      state,
      possessions: possessions.filter(
        ({ holder }) => holder.kind !== "persona" || holder.personaId !== String(actorId),
      ),
    },
    actorId,
  ).theirs;
}

/** The visitor a recorded event is of. */
export function visitorOf(
  attribution:
    | import("@clockgrove/domain").GamePerson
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

/** `VisitorTransition`: the visitor stands where they joined or the exit led, or left the world. */
export const transitionFacts = (state: WorldState, event: VisitorFactEvent) =>
  recorded(() => {
    const transition = decodeVisitorTransition(event);
    const { forbiddenHolds } = event.payload as { forbiddenHolds?: string[] };
    const actor = visitorOf(event.attribution);
    const tracked = leaveTracks(
      forbiddenHolds ? remainingHolds(state, state, forbiddenHolds) : state,
      transition.tracks,
    );
    // Character crossings move the entity with its cargo in the paired mobility event.
    const placed =
      transition.kind === "moved" && actingHolder(actor).kind === "character"
        ? tracked
        : placeBody(
            tracked,
            actor,
            transition,
            decodeOpaqueId(event.eventId, "EventId") as EventId,
            transition.playerNeeds ? { playerNeeds: {} } : undefined,
            transition.from,
          );
    const { waterHarm } = event.payload as Pick<WorldEvent, "waterHarm">;
    if (transition.forGood) return endStay(placed, actor, transition.forGood);
    return waterHarm ? replayHarm(placed, waterHarm.changes, waterHarm.criticalHealth) : placed;
  });

/** `visitor.ended`: a stay ended for good while its player was away from this place. */
export const endedFacts = (state: WorldState, { payload }: VisitorFactEvent) =>
  recorded(() => {
    const { player, forGood, elsewhere } = decodeStayEnded(payload);
    return endStay(state, player, forGood, elsewhere);
  });

/** `visitor.sense`: the visitor found a thing, took cover or changed a light. */
export const senseFacts = (state: WorldState, event: VisitorFactEvent) =>
  recorded(() => {
    const fact = decodeVisitorSense(event);
    if (fact.kind === "departure-view") return state;
    if (fact.kind === "hid") return recordCover(state, visitorOf(event.attribution), fact.objectId);
    if (fact.kind === "discovered" && fact.felt)
      return recordFelt(state, visitorOf(event.attribution), fact.objectId);
    return fact.kind === "discovered"
      ? recordDiscovery(state, visitorOf(event.attribution), fact.objectId, fact.touch)
      : recordFlame(state, fact.objectId, fact.burning, fact.light);
  });

/** `visitor.holding`: a private change to a quote, start, hand or piece. */
export const holdingFacts = (state: WorldState, payload: unknown) =>
  recorded(() => {
    if (isRecord(payload) && payload.action === "activity") return activityFacts(state, payload);
    const quoteRevisions = quoteChangesOf(payload);
    if (quoteRevisions) return createWorldState({ ...state, quoteRevisions });
    const assignment = assignedStartOf(payload);
    if (assignment) {
      const next = applyPlayerStart(state, assignment);
      if (!next) throw new PartitionStateIntegrityError("malformed-document");
      return next;
    }
    const sealed = sealedFactOf(payload);
    if (sealed) return createWorldState({ ...state, games: applySealedFact(state.games, sealed) });
    return createWorldState(
      withPrivateHoldings(
        state,
        applyHoldingFact(state.privateHoldings, decodeHoldingFact(payload)),
      ),
    );
  });

/** A thing came into `holder`'s hands or, for `null`, left whoever had it. */
export const holderFacts = (
  state: WorldState,
  objectId: ObjectId,
  holder: Holder | null,
  move?: Parameters<typeof recordHolder>[3],
) => recorded(() => recordHolder(state, objectId, holder, move));

/** What a recorded move says passed from one owner to another with the thing that moved. */
export const passingFacts = (state: WorldState, payload: unknown) =>
  recorded(() => {
    const { passes = [] } = payload as { readonly passes?: readonly OwnershipPass[] };
    return passes.reduce(applyOwnershipPass, state);
  });

type Brought = readonly { readonly objectId: string }[];

/**
 * `held` without the things withdrawn since: a branch keeps what its cut held, but a deleted photo or
 * recording is gone from its past too. `brought` lists the ones that are not.
 */
export function heldHere(
  held: readonly Possession[],
  brought: Brought,
  { isBrought }: Pick<WorldVisitors, "isBrought">,
): readonly Possession[] {
  const kept = new Set(brought.map(({ objectId }) => objectId));
  return held.filter(({ objectId }) => kept.has(objectId) || !isBrought(objectId));
}

/** A visitor whose view is taken. One invited only to watch never joins, and sees from `watchesFrom`. */
export interface VisitorLooker extends VisitorIdentity {
  readonly watchesFrom?: SpaceId;
}

/** Where a visitor sees from, null when they are nowhere in the world, and what they know of it. */
export function visitorStanding(visitors: WorldVisitors, visitor: VisitorLooker) {
  const body = visitors.body(visitor);
  if (body?.steppedOut?.mode === "out") return { body, anchor: null, senses: emptyVisitorSenses };
  return {
    body,
    anchor: standingIn(body) ?? visitor.watchesFrom ?? null,
    senses: sensesOf(visitors, visitor),
  };
}

/**
 * What the world's state says of a visitor and what is around them: where they are, what they know,
 * who else stands in their room, and who holds the things of `state` or anything the visitor has.
 */
export function visitorView(
  state: WorldState,
  visitor: VisitorLooker,
  brought: Brought,
  visitors: WorldVisitors = visitorsOf(state),
) {
  const standing = visitorStanding(visitors, visitor);
  if (standing.body?.steppedOut?.mode === "out")
    return { ...standing, beside: [], possessions: [] };
  const held = new Map(
    [...visitorsOf(state).held(), ...visitors.heldBy([visitor.personaId])].map((one) => [
      one.objectId,
      one,
    ]),
  );
  return {
    ...standing,
    beside:
      standing.anchor === null
        ? []
        : visitors
            .standing(standing.anchor)
            .filter(({ personaId }) => personaId !== visitor.personaId),
    possessions: heldHere(
      [...held.values()].sort((a, b) => (a.objectId < b.objectId ? -1 : 1)),
      brought,
      visitors,
    ),
  };
}

export type VisitorView = ReturnType<typeof visitorView>;
