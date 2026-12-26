import type { AttributionEnvelope, ObjectId, SpaceId } from "@clockgrove/contracts";
import type {
  CommandWorld,
  VisitorIdentity,
  WorldBehaviorPack,
  WorldState,
} from "@clockgrove/domain";
import { visitorKey } from "@clockgrove/domain";
import {
  liftingPersonas,
  type PlaceSeeds,
  returnBody,
  sensesOf,
  type VisitorSenses,
  visitorDark,
  visitorStops,
  visitorsOf,
  withAmounts,
  withOwners,
} from "@clockgrove/kernel";
import type { JournalExecuteRequest } from "../journal.js";
import { type ActPerception, refused, type VisitorAct } from "../visitor/act.js";
import { withdrawal } from "../visitor/families.list.js";
import type {
  InstalledVisitorPolicy,
  JudgedAct,
  VisitorDeclined,
  VisitorFamily,
  VisitorPayload,
} from "../visitor/family.js";
import type { ListedInvitations } from "../visitor/offers.js";
import { textsIn } from "../visitor/reading.js";
import { visitorFamilies } from "../visitor/registered.js";
import { settleVisitorSenses } from "../visitor/senses.js";
import type { AdmittedVisitorAct } from "../visitor-command.js";
import type { WorldPerceptionPolicy } from "../world-perception.js";
import { WorldContinuationPendingError } from "./errors.js";
import { commandPerceptions } from "./perceive.js";
import { takingTime } from "./play-time.js";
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
  world: CommandWorld,
  perceiver: WorldPerceptionPolicy | undefined,
): PlaceSeeds | undefined {
  if (
    locked.players?.some((p) => p.steppedOut && visitorKey(p) === visitorKey(actingPlayer(request)))
  )
    return undefined;
  const personaId = request.authorityDecision.inputs.personaId!;
  const anchor = locked.visitorAnchor ?? undefined;
  // An act that carries another reads what that one reads.
  const {
    family,
    command: { type, payload },
  } = admitted.carried ?? {
    family: admitted.family,
    command: request.command,
  };
  const reads = family.reads?.(
    { type, payload: payload as VisitorPayload },
    { policy, anchor, personaId, world, behavior },
  );
  if (reads === undefined) return undefined;
  const spaces = [anchor ?? policy.entrySpaceId, ...(reads.spaces ?? [])];
  const named = new Set<string>(reads.named);
  const referenced = new Set<string>();
  const receivers = new Set(named).add(personaId);
  // Whoever lifts with others bears a share of it beside what they hold.
  const lifting = liftingPersonas(world);
  for (const persona of lifting) receivers.add(persona);
  // Where each thing being lifted is says whether who goes away lets go of it.
  for (const { objectId } of world.lifts ?? []) referenced.add(objectId);
  for (const { objectId, holder } of locked.holdings?.possessions ?? [])
    if (receivers.has(holder.kind === "persona" ? holder.personaId : holder.objectId))
      named.add(objectId);
  // An absent caller has empty senses until restored inside the selected place.
  const burning = locked.live?.visitors.burning() ?? locked.visitorSenses?.burning ?? [];
  for (const id of burning) referenced.add(id);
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
    personas: [personaId, ...(reads.personas ?? []), ...lifting],
  };
}

function actingPlayer(request: JournalExecuteRequest) {
  return {
    principalId: request.authorization.principalId,
    worldMembershipId: request.authorityDecision.inputs.worldMembershipId!,
    personaId: request.authorityDecision.inputs.personaId!,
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
  /** Whether more than one player has been in the world: then whose a thing is, is asked. */
  shared: boolean,
  standing?: { visitor: VisitorIdentity; offset: number; roles: readonly string[] },
): WorldCommandAppend {
  const { family } = admitted;
  const player = actingPlayer(request);
  const returning =
    !standing && locked.players?.find((p) => visitorKey(p) === visitorKey(player))?.steppedOut;
  if (returning) {
    state = returnBody(state, player);
    if (returning.mode === "out") senses = sensesOf(visitorsOf(state), player);
    if (returning.returnTo)
      locked = {
        ...locked,
        visitorListeners: [
          ...(locked.visitorListeners ?? []),
          { ...player, spaceId: returning.returnTo },
        ],
      };
  }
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
  const anchor = locked.visitorAnchor ?? null;
  const decided = admitted.decide(anchor, { state, senses });
  if (!decided.ok) return declined(family, decided);
  const carried = admitted.carried;
  const { inputs } = request.authorityDecision;
  const { commandId } = request.command;
  // What acts divided off or made is named and handled like the pack's own things.
  const actAt = (spaceId: SpaceId): VisitorAct => {
    const lit = !visitorDark(installed.policy, spaceId, state, senses);
    const named = withAmounts(installed.policy, behavior.policy.amounts, state, lit);
    const policy = withOwners(named, behavior.policy.ownership, shared);
    return {
      request,
      locked,
      behavior,
      installed: { ...installed, policy },
      policy,
      state,
      current: { state, possessions: locked.holdings?.possessions ?? [] },
      senses,
      spaceId,
      principalId: standing?.visitor.principalId ?? request.authorization.principalId,
      personaId: standing?.visitor.personaId ?? inputs.personaId!,
      worldMembershipId: standing?.visitor.worldMembershipId ?? inputs.worldMembershipId!,
      ...(standing && { standingRoles: standing.roles }),
      commandId,
      attribution,
      eventId: controlEventId(request, standing?.offset),
      referee,
      perception,
      offers: (scene) => visitorFamilies.flatMap((listed) => listed.offers(scene)),
      append: (type, payload, record) =>
        appendControl(
          request,
          locked,
          type,
          payload,
          {
            visitorSpaceId: spaceId,
            simulationTime: state.simulationTime,
            ...record,
            ...(returning && { returning: true }),
          },
          standing?.offset,
        ),
      perceiveEvents: (after, append) =>
        perception === undefined
          ? append
          : {
              ...append,
              perceptions: commandPerceptions(perception, state, after, append.events, commandId),
            },
    };
  };
  const act = actAt(decided.spaceId);
  const sent = carried
    ? { ...act, carried: carriedBy(carried.family, carried.decide(anchor, act), actAt) }
    : act;
  // A response happens during the triggering step, without advancing the clock again.
  if (standing) return family.run(sent, decided);
  return takingTime(
    request,
    locked,
    installed.policy,
    state.simulationTime,
    // An act that carries another takes as long as that one.
    carried?.command ?? request.command,
    family.run(sent, decided),
  );
}

/** The roster after the act, and the changes accumulated before it. Refusals consume neither. */
export function visitorAnswer(
  request: JournalExecuteRequest,
  locked: LockedPartitionState,
  answer: WorldCommandAppend,
): WorldCommandAppend {
  const player = actingPlayer(request);
  if (locked.clockPolicy?.time !== "play" || !locked.players) return answer;
  const key = visitorKey(player);
  const self = locked.players.find((p) => visitorKey(p) === key);
  if (!self && answer.outcome !== "committed") return answer;
  const after = locked.live?.visitors ?? (answer.after && visitorsOf(answer.after.state));
  const others = locked.players
    .filter((p) => visitorKey(p) !== key)
    .map((p) => after?.body(p) ?? p)
    .map((p) => ({
      personaId: p.personaId,
      ...(p.steppedOut && { steppedOut: p.steppedOut.mode }),
    }));
  const changes = locked.clockPolicy.reports?.find((r) => r.player === key)?.changes ?? [];
  const clockChanges = changes.map(({ act, elapsedMs }) => ({ act, elapsedMs: String(elapsedMs) }));
  const declaredBy = self?.steppedOut?.declaredBy;
  return {
    ...answer,
    stableResult: {
      ...(answer.stableResult as object),
      others,
      clockChanges,
      ...(declaredBy && answer.outcome === "committed" && { steppedOutBy: declaredBy }),
    },
  };
}

/** An act its family declines before it runs, with the denial the journal keeps of it. */
function declined(family: VisitorFamily, decision: VisitorDeclined): WorldCommandAppend {
  const { visitorDenial: _, ...refusal } = refused(decision);
  const recorded = family.recordedDenials?.includes(decision.code) ?? true;
  return recorded ? { visitorDenial: decision.code, ...refusal } : refusal;
}

/** The ordinary act another carries, judged and run by its own family as if it had been sent alone. */
function carriedBy(
  family: VisitorFamily,
  decided: ReturnType<AdmittedVisitorAct["decide"]>,
  actAt: (spaceId: SpaceId) => VisitorAct,
): NonNullable<VisitorAct["carried"]> {
  if (!decided.ok) {
    const refusal = declined(family, decided);
    return { judge: () => ({ refused: refusal }), run: () => refusal };
  }
  const at = actAt(decided.spaceId);
  return {
    judge() {
      let judged: JudgedAct | undefined;
      const answer = family.run(
        {
          ...at,
          perception: undefined,
          perceiveEvents: (_after, append) => append,
          append(type, payload, record = {}) {
            judged = { type, payload, record };
            const { settlement } = record;
            const sensory =
              settlement && settleVisitorSenses({ ...settlement, firstEventIndex: 0 });
            return sensory && !sensory.ok
              ? refused(sensory)
              : { outcome: "committed", events: [], projectionDelta: null, stableResult: null };
          },
        },
        decided,
      );
      if (answer.outcome !== "committed") return { refused: answer };
      if (!judged) throw new TypeError("a carried act appends itself");
      return judged;
    },
    run: () => family.run(at, decided),
  };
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
