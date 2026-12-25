import type { AttributionEnvelope, ObjectId, SpaceId } from "@clockgrove/contracts";
import { placeOfSpace, type WorldBehaviorPack, type WorldState } from "@clockgrove/domain";
import { type PlaceSeeds, type VisitorSenses, visitorStops, withAmounts } from "@clockgrove/kernel";
import type { JournalExecuteRequest } from "../journal.js";
import { type ActPerception, refused, type VisitorAct } from "../visitor/act.js";
import { withdrawal } from "../visitor/families.js";
import type { InstalledVisitorPolicy, VisitorPayload } from "../visitor/family.js";
import type { ListedInvitations } from "../visitor/offers.js";
import { textsIn } from "../visitor/reading.js";
import { visitorFamilies } from "../visitor/registered.js";
import type { AdmittedVisitorAct } from "../visitor-command.js";
import type { WorldPerceptionPolicy } from "../world-perception.js";
import { WorldContinuationPendingError } from "./errors.js";
import { commandPerceptions } from "./perceive.js";
import { appendControl, controlEventId } from "./record.js";
import type { LockedPartitionState, WorldCommandAppend, WorldCommandPorts } from "./types.js";

/** Everything a world's perception policy names: whoever perceives, and what its rules are about. */
export function perceptionNames({ actors, policy }: WorldPerceptionPolicy): Iterable<string> {
  return textsIn([actors, policy]);
}

/** A visitor's admitted act, as the kernel step is handed it. */
export interface Visit {
  readonly admitted: AdmittedVisitorAct;
  readonly installed: InstalledVisitorPolicy;
  readonly referee: WorldCommandPorts["referee"];
  /** The room the act was chosen in, when it holds only there. */
  readonly from?: SpaceId;
  /** The invitations the act was chosen on, when it rewrites them. */
  readonly invited?: ListedInvitations;
}

/**
 * What a visitor's act on a live world reads (#1964): the room they are in, or enter by, and the one
 * they move to; and, wherever they are, the things the act names, what its visitor and whoever it
 * gives to hold, what burns, what sounds, and whoever the world's perception policy names; for an act
 * on a plot or an offer, the goods of everyone it is between, and for words that may stop a walk what
 * the kernel reads to stop it. The kernel's place adds every actor, and
 * what is inside the things the act names or those people hold. `undefined` for an act that makes or
 * removes things, as one that may divide an amount does, and for a referee's, which read the world whole (`reads` of its family).
 */
export function visitorPlace(
  { admitted, installed: { policy } }: Visit,
  request: JournalExecuteRequest,
  behavior: WorldBehaviorPack["policy"],
  locked: LockedPartitionState,
  world: Pick<WorldState, "commons" | "plots" | "simulationTime" | "trades">,
  perceiver: WorldPerceptionPolicy | undefined,
): PlaceSeeds | undefined {
  const personaId = request.authorityDecision.inputs.personaId!;
  const anchor = locked.visitorAnchor ?? undefined;
  const { type, payload } = request.command;
  const reads = admitted.family.reads?.(
    { type, payload: payload as VisitorPayload },
    { policy, anchor, personaId, world, behavior },
  );
  if (reads === undefined) return undefined;
  const spaces = [anchor ?? policy.entrySpaceId, ...(reads.spaces ?? [])];
  const named = new Set<string>(reads.named);
  const referenced = new Set<string>();
  const receivers = new Set(named).add(personaId);
  for (const { objectId, holder } of locked.holdings?.possessions ?? [])
    if (receivers.has(holder.kind === "persona" ? holder.personaId : holder.objectId))
      named.add(objectId);
  for (const id of locked.visitorSenses?.burning ?? []) referenced.add(id);
  for (const { entityId } of policy.standingSounds ?? [])
    if (entityId !== undefined) referenced.add(entityId);
  if (perceiver) for (const name of perceptionNames(perceiver)) referenced.add(name);
  const stops = reads.stops ? visitorStops(behavior, locked.document.schedules) : {};
  for (const id of stops.referenced ?? []) referenced.add(id);
  return {
    ...stops,
    spaces,
    things: reads.things ?? [],
    named: [...named],
    referenced: [...referenced],
    personas: [personaId],
  };
}

/** Judges an admitted act on the locked state: its family records it, or it is refused. */
export function runVisit(
  { admitted, installed, referee, from, invited }: Visit,
  request: JournalExecuteRequest,
  locked: LockedPartitionState,
  attribution: AttributionEnvelope,
  behavior: WorldBehaviorPack,
  state: WorldState,
  senses: VisitorSenses,
  perception: ActPerception | undefined,
): WorldCommandAppend {
  const { family } = admitted;
  if (from !== undefined && locked.visitorAnchor && locked.visitorAnchor !== from)
    return {
      ...refused({
        code: "scene-changed",
        reason: "You have moved on since you said that. Say it again if you still mean it.",
      }),
      visitorDenial: "policy-denied",
    };
  if (invited) {
    const room = state.commons?.rooms.find(({ spaceId }) => spaceId === invited.spaceId);
    // Both lists are sorted, as the room keeps them.
    if ((room?.admitted ?? []).join("\0") !== invited.personaIds.join("\0"))
      return {
        ...refused({
          code: "scene-changed",
          reason:
            "Who is invited there has changed since you said that. Say it again if you still mean it.",
        }),
        visitorDenial: "policy-denied",
      };
  }
  const decided = admitted.decide(locked.visitorAnchor ?? null, { state, senses });
  if (!decided.ok) {
    const { visitorDenial, ...refusal } = refused(decided);
    const recorded = family.recordedDenials?.includes(decided.code) ?? true;
    return recorded ? { visitorDenial: decided.code, ...refusal } : refusal;
  }
  const { inputs } = request.authorityDecision;
  const { commandId } = request.command;
  const { spaceId } = decided;
  // Only characters and things cross between places so far; a player stays in the place they entered.
  if (state.place && placeOfSpace(behavior.policy, spaceId)?.placeId !== state.place.placeId)
    return {
      ...refused({
        code: "other-place",
        reason: "That way leads out of this place, and you cannot go there yet.",
      }),
      visitorDenial: "policy-denied",
    };
  // What acts divided off or made is named and handled like the pack's own things.
  const policy = withAmounts(installed.policy, behavior.policy.amounts, state);
  const act: VisitorAct = {
    request,
    locked,
    behavior,
    installed: { ...installed, policy },
    policy,
    state,
    current: { state, possessions: locked.holdings?.possessions ?? [] },
    senses,
    spaceId,
    principalId: request.authorization.principalId,
    personaId: inputs.personaId!,
    worldMembershipId: inputs.worldMembershipId!,
    commandId,
    attribution,
    eventId: controlEventId(request),
    referee,
    perception,
    offers: (scene) => visitorFamilies.flatMap((listed) => listed.offers(scene)),
    append: (type, payload, record) =>
      appendControl(request, locked, type, payload, {
        visitorSpaceId: spaceId,
        simulationTime: state.simulationTime,
        ...record,
      }),
    perceiveEvents: (after, append) =>
      perception === undefined
        ? append
        : {
            ...append,
            perceptions: commandPerceptions(perception, state, after, append.events, commandId),
          },
  };
  return family.run(act, decided);
}

/** The world's own `visitor.withdrawn`: the journal's check says whether it may. */
export function withdrawGone(
  request: JournalExecuteRequest,
  locked: LockedPartitionState,
  thing: ObjectId,
): WorldCommandAppend {
  if (locked.continuation !== undefined)
    throw new WorldContinuationPendingError(
      request.command.commandId,
      locked.continuation.commandId,
    );
  const withdrawn = withdrawal(locked, locked.document.state, thing);
  if (!withdrawn.ok) {
    // No visitor asked, so there is no visitor's denial to record.
    const { visitorDenial: _, ...refusal } = refused(withdrawn);
    return refusal;
  }
  return appendControl(request, locked, withdrawn.type, withdrawn.payload, withdrawn.record);
}
