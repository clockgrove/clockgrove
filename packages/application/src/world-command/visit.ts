import {
  type AttributionEnvelope,
  decodeAttributionEnvelope,
  type ObjectId,
  type SpaceId,
} from "@clockgrove/contracts";
import {
  borneBy,
  type CommandWorld,
  personaHolder,
  personOf,
  placeOfSpace,
  relocated,
  sameHolder,
  type VisitorIdentity,
  visitorKey,
  type WorldBehaviorPack,
  type WorldState,
} from "@clockgrove/domain";
import {
  declaredActors,
  emptyVisitorSenses,
  handlingAudience,
  hidesVisitorItems,
  type PlaceSeeds,
  payForService,
  returnBody,
  roomAcoustics,
  sensesOf,
  sha256Hex,
  type VisitorSenses,
  visitorsOf,
} from "@clockgrove/kernel";
import type { JournalExecuteRequest } from "../journal.js";
import { decodePartitionState } from "../partition-state.js";
import { type ActPerception, actMap, refused, type VisitorAct } from "../visitor/act.js";
import { activityOf } from "../visitor/activity.js";
import { leadsOut, outOfPlace, withRoomFrame } from "../visitor/crossing.js";
import { VISITOR_MOBILITY, VISITOR_TRANSITION } from "../visitor/events.js";
import { plainTry, VISITOR_BRING, withdrawal } from "../visitor/families.list.js";
import type {
  InstalledVisitorPolicy,
  JudgedAct,
  VisitorDeclined,
  VisitorFamily,
  VisitorPayload,
} from "../visitor/family.js";
import { isHarmChoice } from "../visitor/harm-choice.js";
import { keptDenial, spendsHeld } from "../visitor/holding-for.js";
import { lostOffers } from "../visitor/lapsing.js";
import { suggestLight } from "../visitor/lights.js";
import { frameOf, handsMap } from "../visitor/mobility.js";
import { namedAct } from "../visitor/names.js";
import { missingForAct } from "../visitor/needs.js";
import type { ListedInvitations } from "../visitor/offers.js";
import { keepPromise } from "../visitor/promises.js";
import { pursuedBy } from "../visitor/pursuit.js";
import { actionOf } from "../visitor/reading.js";
import { refusalRecord } from "../visitor/refusal-record.js";
import { visitorFamilies } from "../visitor/registered.js";
import { isResidentEvidence, settleVisitorSenses } from "../visitor/senses.js";
import { afterPractice, afterRest, soundPractice } from "../visitor/working.js";
import { type AdmittedVisitorAct, admitVisitorAct } from "../visitor-command.js";
import type { WorldPerceptionPolicy } from "../world-perception.js";
import { putOutside } from "./acting.js";
import { checks } from "./checks.list.js";
import { WorldContinuationPendingError } from "./errors.js";
import { jointEvidence, performedActs, withActEvidence } from "./game-evidence.js";
import { playingGame, type SettlingRound } from "./game-turns.js";
import { commandPerceptions } from "./perceive.js";
import { rosterChoice, rosterSkip, takingTime, visitorActKind } from "./play-time.js";
import { policies } from "./policies.list.js";
import { reads as visitReads } from "./reads.list.js";
import { appendControl, controlEventId } from "./record.js";
import type {
  InLine,
  LockedPartitionState,
  WorldCommandAppend,
  WorldCommandPorts,
  WorldCommandStep,
} from "./types.js";
import type { VisitSeeds } from "./visit-rule.js";

export { perceptionNames } from "./reads/perception.js";

/** A visitor's admitted act, as the kernel step is handed it. */
export interface Visit {
  readonly visitorHistory?: WorldCommandPorts["visitorHistory"];
  /** Inspect the scene as the admitted actor before a projected action. */
  readonly inspect?: (act: VisitorAct) => void;
  readonly admitted: AdmittedVisitorAct;
  readonly installed: InstalledVisitorPolicy;
  readonly wallTime?: () => bigint;
  readonly accountEvidence?: WorldCommandPorts["accountEvidence"];
  readonly referee: WorldCommandPorts["referee"];
  /** The room the act was chosen in, when it holds only there. */
  readonly from?: SpaceId;
  /** The invitations the act was chosen on, when it rewrites them. */
  readonly invited?: ListedInvitations;
  readonly inLine?: InLine;
}

/**
 * What a visitor's act on a live world reads (#1964): the room they are in, or enter by, and the one
 * they move to; and, wherever they are, the things the act names, what its visitor and whoever it
 * gives to hold, what burns, what sounds, and the references its perception rules require; for an act
 * on a plot or an offer, the goods of everyone it is between, and for words that may stop a walk what
 * the kernel reads to stop it. The kernel's place adds
 * what is inside the things the act names or those people hold. `undefined` for an act that makes or
 * removes things without naming them first, as one that may divide an amount does, and for a referee's, which read the world whole (`reads` of its family).
 */
export function visitorPlace(
  { admitted, installed: { policy } }: Visit,
  request: JournalExecuteRequest,
  behavior: WorldBehaviorPack["policy"],
  locked: LockedPartitionState,
  world: CommandWorld,
  perceiver: WorldPerceptionPolicy | undefined,
): PlaceSeeds | undefined {
  // A landing needs every voter and every body in the landing room. Bringing a desk
  // item puts it directly in hand and cannot trigger a landing.
  const steps = policy.playerNeeds?.harmSteps;
  if (
    request.command.type !== VISITOR_BRING &&
    (steps?.deepWater || steps?.fall || (steps?.collapse && world.structure))
  )
    return undefined;
  if (
    locked.players?.some(
      (p) =>
        p.steppedOut && visitorKey(p) === visitorKey(locked.departing ?? actingPlayer(request)),
    )
  )
    return undefined;
  const personaId = locked.departing?.personaId ?? request.authorityDecision.inputs.personaId!;
  const anchor = locked.visitorAnchor ?? undefined;
  // An act that carries another reads what that one reads.
  const {
    family,
    command: { type, payload },
  } = admitted.carried ?? {
    family: admitted.family,
    command: request.command,
  };
  const places =
    type === "visitor.move" || type === "visitor.ask"
      ? locked.live?.visitors.body(locked.departing ?? actingPlayer(request))?.places
      : undefined;
  const input = { policy, anchor, personaId, world, behavior, places };
  if (behavior.shops?.playerOffers?.some((offer) => "when" in offer)) return undefined;
  const reads = family.reads?.({ type, payload: payload as VisitorPayload }, input);
  if (reads === undefined) return undefined;
  const named = new Set<string>(reads.named);
  const addressed = (payload as VisitorPayload).actorId;
  const stops =
    reads.stops === true &&
    (family.id !== "speech" ||
      typeof addressed !== "string" ||
      locked.live?.thing(addressed)?.movement?.status === "active");
  const context = { ...input, locked, perceiver, stops };
  const place: VisitSeeds = {
    spaces: [...(reads.spaces ?? [])],
    things: [...(reads.things ?? [])],
    personas: [...(reads.personas ?? [])],
    named,
    referenced: new Set(),
    receivers: new Set(named),
  };
  if (reads.localVisitors && anchor && locked.live)
    for (const body of locked.live.visitors.standing(anchor)) place.personas.push(body.personaId);
  // A vote can start someone else’s requested rest in another room.
  if (
    (policy.tiredness?.warm || policy.bodies?.some((b) => b.tiredness && b.tiredness.warm)) &&
    (type === "visitor.wait" || rosterChoice(policy, { type, payload }) !== undefined)
  )
    for (const choice of locked.clockPolicy?.skip ?? [])
      if (choice.until !== undefined) place.personas.push(choice.personaId);
  for (const read of visitReads) read(context, place);
  const { receivers: _, referenced, ...seeds } = place;
  // A drop or a load can spill hidden contents. Record discoveries for every witness.
  const action = actionOf(payload)?.kind;
  // Explicit event subscriptions still carry a use (such as a bell) beyond
  // the room. They do not extend the audience of words or handling.
  if (
    anchor &&
    perceiver &&
    locked.live &&
    (family.id === "using" || family.id === "fastening" || family.id === "asking")
  ) {
    const declared = declaredActors(perceiver);
    for (const room of roomAcoustics(perceiver, anchor, locked.live.head).soundNeighbors ?? [])
      for (const id of locked.live.occupants(room)) if (declared.has(id)) referenced.add(id);
  }
  const subscribers = perceiver?.policy.subscribers;
  if (family.id !== "speech" && type !== VISITOR_MOBILITY && Array.isArray(subscribers))
    for (const subscriber of subscribers)
      if (typeof subscriber?.observerId === "string") referenced.add(subscriber.observerId);
  const modalities = perceiver?.policy.modalities;
  const sound =
    type === "visitor.say" && !seeds.timed && Array.isArray(modalities)
      ? modalities.find((entry) => entry?.modality === "sound")?.range
      : undefined;
  if (sound !== undefined) {
    for (const exchange of locked.live?.head.exchanges ?? [])
      if (exchange.personaId === personaId) referenced.add(exchange.actorId);
  }
  const canReveal =
    (action === "drop" || action === "placeInContainer") && hidesVisitorItems(policy);
  return {
    ...seeds,
    ...(!seeds.timed && { localInteraction: true as const }),
    ...(Number.isSafeInteger(sound) && sound >= 0 && { speechRange: BigInt(sound) }),
    ...(canReveal && { allVisitors: true }),
    fastenings: policy.fastenings,
    named: [...named],
    referenced: [...referenced],
  };
}

/** Evidence for a visitor interaction is private to possible witnesses. */
export function meetingWitnesses(
  request: JournalExecuteRequest,
  locked: LockedPartitionState,
  perception: WorldPerceptionPolicy,
  installed: InstalledVisitorPolicy | undefined,
  here: () => readonly string[],
) {
  const room = locked.visitorAnchor;
  const action = actionOf(request.command.payload);
  const pickup = action?.kind === "pickup" || action?.kind === "removeFromContainer";
  if (!room || !installed || (!pickup && request.command.type !== "visitor.say")) return here();
  const visitor = actingPlayer(request);
  const map = { ...installed.policy, ...(installed.facts && { facts: installed.facts }) };
  const target =
    pickup && "objectId" in action && typeof action.objectId === "string"
      ? action.objectId
      : undefined;
  const { seen, reduced, heard } = handlingAudience(
    locked.document.state,
    room,
    map,
    locked.visitorSenses ?? emptyVisitorSenses,
    perception,
    target,
    visitor,
  );
  return pickup ? [...seen, ...reduced] : heard;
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
  visit: Visit,
  asked: JournalExecuteRequest,
  locked: LockedPartitionState,
  attribution: AttributionEnvelope,
  behavior: WorldBehaviorPack,
  state: WorldState,
  senses: VisitorSenses,
  perception: ActPerception | undefined,
  /** Whether more than one player has been in the world: then whose a thing is, is asked. */
  shared: boolean,
  standing?: {
    visitor: VisitorIdentity;
    offset: number;
    roles: readonly string[];
    settling?: SettlingRound;
    inspect?: (act: VisitorAct) => void;
  },
): WorldCommandAppend {
  const { admitted, installed, referee, accountEvidence } = visit;
  const { family } = admitted;
  const { inLine } = visit;
  const behind = inLine && "behind" in inLine ? inLine.behind : undefined;
  // At its turn an act names the revision it is judged on; the journal was asked to expect none.
  let request =
    inLine && "turn" in inLine
      ? {
          ...asked,
          command: { ...asked.command, expected: { partitionRevision: state.revision } },
        }
      : asked;
  const departing = standing ? undefined : locked.departing;
  const player = departing ?? actingPlayer(request);
  // The authority decision belongs to the caller. The transition and every drop
  // belong to the departing body, as with a response to a standing instruction.
  if (departing) {
    const { principalId, personaId, worldMembershipId } = departing;
    attribution = {
      ...attribution,
      initiatorId: request.authorization.principalId,
      effectiveActorId: personaId,
      principalId,
      personaId,
      worldMembershipId,
    };
    request = { ...request, command: { ...request.command, attribution } };
    senses = sensesOf(visitorsOf(state), player);
  }
  if (visit.visitorHistory && request.route && !standing && !departing) {
    const { live: _live, ...snapshot } = locked;
    const trial = { admitted, installed, referee: undefined };
    visit.visitorHistory(request.route.partitionId, snapshot.coveredHeadSequence, (prior) => {
      const bodies = visitorsOf(prior);
      const body = bodies.body(player);
      if (!body) return false;
      const command = { ...request.command, expected: { partitionRevision: prior.revision } };
      const result = runVisit(
        trial,
        { ...request, command },
        {
          ...snapshot,
          visitorAnchor: body.spaceId,
          revision: prior.revision,
          document: { ...snapshot.document, state: prior },
          ...(snapshot.holdings && {
            holdings: { ...snapshot.holdings, possessions: bodies.held() },
          }),
        },
        attribution,
        behavior,
        prior,
        sensesOf(bodies, player),
        undefined,
        bodies.shared(),
      );
      return (
        result.outcome === "committed" ||
        (result.stableResult as { refusal?: { code?: string } }).refusal?.code ===
          "confirmation-required"
      );
    });
  }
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
  const timed = admitted.carried?.command ?? request.command;
  const workTurn = behavior.policy.utility?.work?.turnMs;
  const input = { visit, request, locked, state, timed, workTurn, behind, standing: !!standing };
  for (const check of checks) {
    const denial = check(input);
    if (denial) return { ...refused(denial), visitorDenial: "policy-denied" };
  }
  const anchor = locked.visitorAnchor ?? null;
  const current = { state, possessions: locked.holdings?.possessions ?? [] };
  const decided = admitted.decide(anchor, { ...current, senses, amounts: behavior.policy.amounts });
  if (!decided.ok) {
    const answer = declined(family, decided);
    if (!anchor || standing || decided.code !== "too-dark") return answer;
    const policy = actMap(installed.policy, state, player, anchor);
    return suggestLight(answer, policy, current, { personaId: player.personaId, senses });
  }
  const carried = admitted.carried;
  const { inputs } = request.authorityDecision;
  const { commandId } = request.command;
  const { spaceId } = decided;
  // A player leaves the place by their own move alone: not by an instruction they left, nor by an act
  // that carries the move.
  const leaves = (to: SpaceId) => outOfPlace(behavior.policy, state, to);
  const onlyThemselves = leadsOut("You can only go there by taking it yourself.");
  if (standing && leaves(spaceId)) return onlyThemselves;
  /** Whether the act ended an offer or changed a way agreement. */
  let agreementChanged = false;
  // Who goes after the visitor, and an offer that ends, are of the act too: the state its events left
  // is the one it appended, not the one its family made.
  const perceived = (append: WorldCommandAppend): WorldCommandAppend =>
    perception === undefined || append.state === undefined
      ? append
      : {
          ...append,
          perceptions: commandPerceptions(
            perception,
            state,
            append.state,
            append.events,
            commandId,
          ),
        };
  const actAt = (spaceId: SpaceId, performed = true): VisitorAct => {
    const { principalId, personaId, worldMembershipId } = standing?.visitor ?? player;
    const actor = { principalId, personaId, worldMembershipId };
    const context = { behavior: behavior.policy, state, senses, spaceId, shared, actor };
    let base: InstalledVisitorPolicy["policy"] & Pick<InstalledVisitorPolicy, "facts"> =
      installed.facts ? { ...installed.policy, facts: installed.facts } : installed.policy;
    for (const apply of policies) base = apply(base, context);
    const policy = actMap(base, state, actor, spaceId);
    const act: VisitorAct = {
      putOutside,
      // A family reads its actor's roles here, which are never those of whoever set the act off.
      request: standing
        ? {
            ...request,
            authorityDecision: {
              ...request.authorityDecision,
              inputs: {
                ...inputs,
                roles: standing.roles as typeof inputs.roles,
                personaId: actor.personaId,
                worldMembershipId: actor.worldMembershipId,
              },
            },
          }
        : request,
      locked,
      behavior,
      installed: { ...installed, policy, ...(policy.facts && { facts: policy.facts }) },
      policy,
      state,
      current,
      senses,
      spaceId,
      ...actor,
      ...(standing && { standingRoles: standing.roles }),
      commandId,
      attribution,
      eventId: controlEventId(request, standing?.offset),
      eventAt: (index) => controlEventId(request, (standing?.offset ?? 0) + index),
      referee,
      ...(accountEvidence && !standing && { accountEvidence }),
      perception,
      offers: (scene) => visitorFamilies.flatMap((listed) => listed.offers(scene)),
      append: (type, payload, record = {}) => {
        if (record.changed && spendsHeld(state, record.changed)) return refused(keptDenial);
        if (state.games?.open.length && policy.games?.some((game) => game.needs)) {
          const denial = missingForAct(act, { type, payload, record });
          if (denial) return denial;
        }
        const promised = keepPromise(act, record);
        if (!promised)
          return refused({ code: "declined", reason: "They cannot keep their promise here." });
        record = promised;
        return appendControl(
          request,
          locked,
          type,
          payload,
          {
            visitorSpaceId: spaceId,
            ...pursuedBy(installed.facts, {
              policy,
              state,
              behavior,
              attribution,
              commandId,
              actor,
              perception,
            }),
            simulationTime: state.simulationTime,
            ...afterRest(
              act,
              skip?.resting,
              performed &&
                (policy.knowHow?.some((skill) => skill.workedOutBy && "act" in skill.workedOutBy) ||
                  policy.tiredness?.easeOnEat ||
                  policy.bodies?.some((b) => b.tiredness && b.tiredness.easeOnEat))
                ? afterPractice(act, timed, visitorActKind(timed.type, timed.payload), record)
                : record,
            ),
            ...(performed &&
              record.settlement &&
              policy.knowHow?.some(
                (skill) => skill.workedOutBy && "soundId" in skill.workedOutBy,
              ) && { onHearing: soundPractice(act) }),
            ...(performed &&
              !departing &&
              policy.commons?.terms?.some((t) => t.days || t.acts || t.withinMs) &&
              timed.type !== "visitor.leave" && {
                activity: (after, events) =>
                  activityOf(
                    act,
                    after,
                    timed.type === "visitor.join"
                      ? []
                      : [
                          ...performedActs(act, timed, events),
                          ...jointEvidence(
                            events,
                            (after.visitors ?? []).map(personOf),
                            () => undefined,
                          ),
                        ],
                  ),
              }),
            ...(performed &&
              behavior.policy.shops?.playerOffers?.some((offer) => "when" in offer) && {
                wages: (after, events) =>
                  payForService(behavior.policy, handsMap(act.installed), state, after, act, [
                    ...performedActs(act, timed, events),
                    ...jointEvidence(events, [act], () => undefined),
                  ]),
              }),
            following(after) {
              const lapses = lostOffers({ commandId, attribution, behavior }, state, after);
              agreementChanged ||=
                lapses.length > 0 ||
                state.deliveries !== after.deliveries ||
                state.waySupport !== after.waySupport ||
                state.holdsFor !== after.holdsFor;
              return lapses;
            },
            ...(returning && { returning: true }),
          },
          standing?.offset,
        );
      },
      perceiveEvents: perceived,
    };
    return act;
  };
  // A carrier may record a claim alone. Only its inner act performs the command.
  const named = namedAct(actAt(decided.spaceId, !carried), decided);
  if (named.refusal) return named.refusal;
  const { act, decision } = named;
  const skip = standing ? undefined : rosterSkip(act, timed);
  visit.inspect?.(act);
  standing?.inspect?.(act);
  const sent = carried
    ? {
        ...act,
        carried: carriedBy(carried.family, carried.decide(anchor, act), actAt, (to) =>
          leaves(to) ? onlyThemselves : undefined,
        ),
      }
    : act;
  if (!standing && isHarmChoice(request.command)) return family.run(sent, decision);
  const run = () => {
    // A sealed wait spends this step. Only the phase can advance the world's clock.
    const judged = (): WorldCommandAppend =>
      standing?.settling && timed.type === "visitor.wait"
        ? {
            outcome: "committed",
            events: [],
            after: locked.document,
            projectionDelta: null,
            stableResult: null,
          }
        : plainTry(sent, timed.type, (actor) => family.run(actor, decision));
    const result = playingGame(sent, timed, judged, visit.wallTime, standing?.settling);
    const append =
      installed.policy.games?.length && !departing ? withActEvidence(sent, timed, result) : result;
    return append.outcome === "committed" &&
      (agreementChanged ||
        append.events.some(
          (event) => isResidentEvidence(event) || event.type === VISITOR_TRANSITION,
        ))
      ? perceived(append)
      : append;
  };
  // A response happens during the triggering step, without advancing the clock again.
  if (standing) return run();
  return takingTime(
    request,
    locked,
    installed.policy,
    state.simulationTime,
    // An act that carries another takes as long as that one.
    timed,
    suggestLight(run(), act.policy, current, act),
    skip,
    workTurn,
    behind,
  );
}

/** The roster after the act, and the changes accumulated before it. Refusals consume neither. */
export function visitorAnswer(
  request: JournalExecuteRequest,
  locked: LockedPartitionState,
  answer: WorldCommandAppend,
): WorldCommandAppend {
  if (answer.outcome === "rejected") {
    const { type, payload } = request.command;
    const refusal = refusalRecord(answer, visitorActKind(type, payload));
    if (refusal)
      answer = { ...answer, projectionDelta: { ...(answer.projectionDelta as object), refusal } };
  }
  const decision = locked.refereeDecision?.answer;
  const nextAct = decision?.ok ? decision.reply.nextAct : decision?.nextAct;
  if (request.command.type === "visitor.referee" && nextAct) {
    answer = {
      ...answer,
      stableResult: { ...(answer.stableResult as object), nextAct },
    };
  }
  if (request.command.type === "visitor.referee" && answer.outcome === "rejected") {
    const { refusal } = answer.stableResult as { refusal: { code: string; reason?: string } };
    const modelStatus =
      refusal.code === "referee-off"
        ? "off"
        : refusal.code === "referee-budget"
          ? "budget"
          : locked.refereeDecision
            ? "unavailable"
            : "not-asked";
    answer = {
      ...answer,
      referee: {
        ...answer.referee,
        modelStatus:
          answer.referee && "receipt" in answer.referee && answer.referee.receipt
            ? answer.referee.modelStatus
            : modelStatus,
        refusal,
      },
    };
  }
  if (answer.outcome === "committed") {
    // Journal sequence gaps would reveal private activity. Speech can share a physical revision.
    const digest = sha256Hex(new TextEncoder().encode(request.command.commandId));
    answer = {
      ...answer,
      stableResult: {
        ...(answer.stableResult as object),
        changeNumber: BigInt(`0x${digest}`).toString(),
      },
    };
  }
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
  denied: (spaceId: SpaceId) => WorldCommandAppend | undefined,
): NonNullable<VisitorAct["carried"]> {
  const kept = decided.ok ? denied(decided.spaceId) : declined(family, decided);
  if (!decided.ok || kept) {
    const refusal = kept!;
    return { judge: () => ({ refused: refusal }), run: () => refusal };
  }
  const named = namedAct(actAt(decided.spaceId), decided);
  if (named.refusal) {
    const refusal = named.refusal;
    return { judge: () => ({ refused: refusal }), run: () => refusal };
  }
  const { act: at, decision } = named;
  return {
    judge() {
      let judged: JudgedAct | undefined;
      const answer = family.run(
        {
          ...at,
          perception: undefined,
          perceiveEvents: (append) => append,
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
        decision,
      );
      if (answer.outcome !== "committed") return { refused: answer };
      if (!judged) throw new TypeError("a carried act appends itself");
      return judged;
    },
    run: () => family.run(at, decision),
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

/** Judge known exits with the admitted move itself. Each branch gets its own document, never the
 * mutable live partition. No part of the resulting append is written. */
export function visitorMoveJudge(
  request: JournalExecuteRequest & { route: NonNullable<JournalExecuteRequest["route"]> },
  locked: LockedPartitionState,
  installed: InstalledVisitorPolicy,
  behavior: WorldBehaviorPack,
) {
  // A hypothetical walk neither queues behind the last act nor starts another clock interval.
  const { live: _live, clockPolicy: _clock, ...snapshot } = locked;
  const attribution = decodeAttributionEnvelope({
    ...request.command.attribution,
    authorityDecisionId: request.authorityDecision.authorityDecisionId,
  });
  const senses = snapshot.visitorSenses ?? emptyVisitorSenses;
  const possessions = snapshot.holdings?.possessions ?? [];
  const personaId = request.authorityDecision.inputs.personaId!;
  return (
    from: SpaceId,
    exit: string,
    projected?: WorldState,
    route?: { knownTo: SpaceId; step: WorldCommandStep },
  ) => {
    const knownTo = route?.knownTo;
    const base = projected ?? snapshot.document.state;
    const state =
      base.place && knownTo && !outOfPlace(behavior.policy, base, knownTo)
        ? withRoomFrame(base, frameOf(installed, knownTo))
        : base;
    const command = {
      ...request.command,
      expected: { partitionRevision: state.revision },
      payload: { schemaVersion: 1, exit },
    };
    const asked = { ...request, command };
    const admitted = admitVisitorAct(asked, installed);
    const move = admitted.decide(from, {
      state,
      senses,
      possessions,
      amounts: behavior.policy.amounts,
    });
    if (!move.ok && move.code === "no-exit") return;
    const spaceId = move.ok ? move.spaceId : knownTo;
    if (!spaceId) return;
    const branch = {
      ...snapshot,
      visitorAnchor: from,
      revision: state.revision,
      document: { ...snapshot.document, state },
    };
    const result = route
      ? route.step(branch)
      : runVisit(
          { admitted, installed, referee: undefined },
          asked,
          branch,
          attribution,
          behavior,
          state,
          senses,
          undefined,
          snapshot.sharedWorld === true || visitorsOf(state).shared(),
        );
    // A crossing commits a departure. Continue from the corresponding arrival instead,
    // keeping the party on this private copy of the walker's map.
    if (result.outcome === "committed" && !outOfPlace(behavior.policy, state, spaceId))
      return {
        spaceId,
        state: result.after?.state ?? (result.state && decodePartitionState(result.state).state),
      };
    const answer = result.stableResult as { refusal?: { reason?: string } };
    const reason = answer.refusal?.reason;
    if (result.outcome !== "committed" && !reason) return;
    // Ask about the next exit with the same load. Never assume the player dropped a particular
    // thing, acquired a key or received help to get past this one.
    const person = personaHolder(personaId);
    const lift = borneBy(state, person, from);
    const party = lift?.bearers ?? [person];
    const cargo = possessions
      .filter(({ holder }) => party.some((one) => sameHolder(one, holder)))
      .map(({ objectId }) => objectId);
    if (lift) cargo.push(lift.objectId);
    for (const one of party) if (one.kind === "character") cargo.push(one.objectId);
    const frameId = frameOf(installed, spaceId);
    const destination = state.place && placeOfSpace(behavior.policy, spaceId);
    const arrival = destination
      ? {
          ...withRoomFrame(state, frameId),
          place: {
            placeId: destination.placeId,
            ...(destination === behavior.policy.places?.[0] && { first: true as const }),
          },
        }
      : state;
    const entities = relocated(arrival, cargo, { spaceId, frameId });
    if (!entities) return { spaceId, reason };
    const visitors = state.visitors?.map((body) =>
      body.spaceId === from &&
      (lift
        ? party.some((one) => sameHolder(one, personaHolder(body.personaId)))
        : visitorKey(body) === visitorKey(actingPlayer(asked)))
        ? { ...body, spaceId }
        : body,
    );
    return { spaceId, reason, state: { ...arrival, entities, ...(visitors && { visitors }) } };
  };
}
