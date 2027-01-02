import {
  type CommandEnvelope,
  type CommandId,
  decodeAttributionEnvelope,
  decodeOpaqueId,
  type EventId,
  type RuleFiringId,
  type SimTimeMs,
  type SpaceId,
} from "@clockgrove/contracts";
import {
  borneBy,
  createWorldState,
  describeOwnershipRefusal,
  describeTendingRefusal,
  hasBuyingWork,
  type LearnedCognition,
  observerCandidates,
  packOfPlace,
  visitorKey,
  type WorldBehaviorPack,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";
import {
  attendingCalls,
  type BeliefPolicy,
  canonicalDocument,
  characterRooms,
  createDeterministicIdSource,
  DEFAULT_RELATIONSHIP_POLICY,
  declaredActors,
  emptyVisitorSenses,
  executeWorldKernel,
  type LiveWorld,
  liftingPersonas,
  outsideRoom,
  type PlaceSeeds,
  type RelationshipPolicy,
  residentJourney,
  resolveLiveDecision,
  restoreNamedRandomState,
  serializeNamedRandomState,
  settledContinuation,
  sha256Hex,
  type ThingLookup,
  thingsOf,
  type UtilityAnswer,
  type UtilityDecisionResolution,
  versionOf,
  visitorsOf,
  WholeWorldRefused,
  type WorldKernelInput,
  withAmounts,
} from "@clockgrove/kernel";
import { TRUSTED_ID_PREFIX } from "../authority-decision.js";
import { decodeCanonicalNode } from "../canonical-node.js";
import { encodeUtilityInputs, routineCognitionReads } from "../decision-cognition-reads.js";
import { JOURNAL_EVENT_REGISTRY } from "../event-registry.js";
import type { JournalDispatchIntent, JournalExecuteRequest } from "../journal.js";
import { verifyJournalRequest } from "../journal-verification.js";
import {
  encodePartitionCognition,
  encodePartitionState,
  scheduleChanges,
} from "../partition-state.js";
import { encodeUtilityDecisions, replayUtilityCommand } from "../replay.js";
import type { InstalledVisitorPolicy } from "../visitor/family.js";
import { fuelChanges } from "../visitor/lights.js";
import { propertyGuards } from "../visitor/mobility.js";

import { settlePhysicalSounds } from "../visitor/senses.js";
import { encodeWorldContinuation } from "../world-continuation.js";
import type { WorldPerceptionPolicy } from "../world-perception.js";
import { roomsElsewhere } from "../world-places.js";
import {
  actsAmongPeople,
  changedThings,
  changesPossessions,
  departedPairs,
  everyThing,
  exceedsMobilityCeiling,
  goneTogether,
  keepsSpot,
  namedByCommand,
  orderFacts,
  outOfReach,
  possessionsAndChanges,
  thingPairs,
} from "./changes.js";
import { conflictingHands } from "./crossing-hands.js";
import {
  PlacesUnreadError,
  UtilityPrepared,
  WorldBehaviorMismatchError,
  WorldContinuationPendingError,
  WorldTimeWorkPendingError,
} from "./errors.js";
import { commandPerceptions } from "./perceive.js";
import type { PlaceMessage } from "./place-message.js";
import { rousedIn, wakened } from "./play-time.js";
import { bindPhysicalContacts, settlePlayerClock } from "./player-clock.js";
import {
  draftOf,
  graphOf,
  headOf,
  type ResidentResponse,
  thingsBefore,
  worldReactionDispatches,
} from "./record.js";
import { ruleCommandId } from "./trusted.js";
import {
  DUE_WORK_ADVANCE_BUDGET,
  type LockedPartitionState,
  type UtilityPick,
  WORLD_COMMAND_ID_STREAM,
  type WorldCommandAppend,
  type WorldKernel,
} from "./types.js";
import { runVisit, type Visit, visitorPlace } from "./visit.js";

/** The world's clock and weather are given to its first place, which every other hears them from. */
export const WORLD_INPUT_ELSEWHERE: WorldCommandAppend = Object.freeze({
  outcome: "rejected",
  events: [],
  projectionDelta: null,
  stableResult: {
    status: "refused",
    refusal: { code: "precondition-failed", path: "command.type", check: "place.world-input" },
  },
});

function countDispatchIntents(intents: readonly JournalDispatchIntent[]) {
  const counts: Record<JournalDispatchIntent["channel"], number> = {
    "world-reactions": 0,
    "cognitive-indexing": 0,
    "external-effects": 0,
  };
  for (const intent of intents) counts[intent.channel] += 1;
  return counts;
}

function totalRandomDraws(state: WorldKernelInput["randomState"]): string {
  return Object.values(state)
    .reduce((sum, stream) => sum + stream.draws, 0n)
    .toString();
}

/**
 * Who and what goes along with whom a `character.go` or `place.depart` sends; undefined when they
 * cannot.
 */
function alongWith(
  { type, attribution, payload }: JournalExecuteRequest["command"],
  thing: ThingLookup,
  /** The world, or the place of it these seeds name. */
  read: (seeds: PlaceSeeds) => WorldState,
  possessions: Parameters<typeof residentJourney>[1]["possessions"],
  policy: Parameters<typeof residentJourney>[0],
  amounts: WorldBehaviorPack["policy"]["amounts"],
) {
  const { objectId, toSpaceId } = payload as Readonly<Record<string, unknown>>;
  const sent = type === "place.depart";
  const goer = sent ? objectId : attribution.effectiveActorId;
  const character = typeof goer === "string" ? thing(goer) : undefined;
  // The kernel says why nobody goes, or nowhere.
  if (character === undefined || typeof toSpaceId !== "string") return { along: [] };
  // The room, and what anyone in it holds, wherever that is kept.
  const held = possessions.flatMap(({ objectId, holder }) =>
    holder.kind === "character" && thing(holder.objectId)?.spaceId === character.spaceId
      ? [objectId]
      : [],
  );
  const state = read({ things: [character.objectId], named: held });
  // What it holds may be an amount, which weighs by its units, or one an act made.
  const map = { ...policy, ...withAmounts(policy, amounts, state) };
  return residentJourney(map, { state, possessions }, character, toSpaceId as SpaceId, sent);
}

export function runKernel(
  request: JournalExecuteRequest,
  installed: WorldBehaviorPack,
  kernel: WorldKernel,
  locked: LockedPartitionState,
  resident?: {
    readonly response: ResidentResponse;
    readonly answeredCall?: WorldKernelInput["answeredCall"];
    readonly warned?: WorldKernelInput["warned"];
    readonly offset: number;
    readonly map: InstalledVisitorPolicy | undefined;
  },
  runAt?: bigint,
  perception?: {
    readonly policy: WorldPerceptionPolicy;
    readonly beliefs?: BeliefPolicy;
    readonly relationships?: RelationshipPolicy;
  },
  learned?: LearnedCognition,
  firing?: {
    readonly id: RuleFiringId;
    readonly perceivedEventId: EventId | undefined;
    readonly spaces: InstalledVisitorPolicy["spaceDefinitions"];
    readonly facts: InstalledVisitorPolicy["facts"];
  },
  authoringDefinitions?: WorldKernelInput["branchAuthoringDefinitions"],
  previewAccounting = false,
  previewPrefix: readonly unknown[] = [],
  previewStartRevision?: string,
  previewRoots?: readonly CommandId[],
  visit?: Visit,
  placementPolicy:
    | (InstalledVisitorPolicy["policy"] & Pick<InstalledVisitorPolicy, "facts">)
    | undefined = resident?.map?.policy,
  pick?: UtilityPick,
  searchMap?: NonNullable<WorldKernelInput["search"]>["map"],
  /** What a place of many needs of the others: their rooms, or the event of one it answers. */
  places?: {
    readonly spaces: InstalledVisitorPolicy["spaceDefinitions"] | undefined;
    readonly message: PlaceMessage | undefined;
  },
): WorldCommandAppend {
  if (locked.packContentHash !== installed.contentHash) {
    throw new WorldBehaviorMismatchError(locked.packContentHash, installed.contentHash);
  }
  const { place } = headOf(locked);
  const behavior = packOfPlace(installed, headOf(locked));
  const message = places?.message;
  let crossing = message && "crossing" in message ? message.crossing : undefined;
  // Whether a player who comes may still act here is asked, and held, in the transaction that takes
  // them in.
  if (message?.kind === "arrive" && message.crossing.departure.player !== undefined) {
    if (locked.admitsPlayer === undefined) throw new PlacesUnreadError();
    if (!locked.admitsPlayer) crossing = { ...message.crossing, refuse: "place.no-membership" };
    else if (conflictingHands(locked, placementPolicy?.holdings))
      crossing = { ...message.crossing, refuse: "place.already-here" };
  }
  if (place && !place.first && !message && request.command.type === "world.weather.set")
    return WORLD_INPUT_ELSEWHERE;
  const otherRooms =
    place && places?.spaces
      ? roomsElsewhere(installed.policy, place.placeId, places.spaces)
      : undefined;
  const { command, authorityDecision } = request;
  // The journal attribution of this command's events: its own, sealed with its own decision.
  const attribution = decodeAttributionEnvelope({
    ...command.attribution,
    authorityDecisionId: authorityDecision.authorityDecisionId,
  });
  // A chunk resumes the origin call: the kernel binds the continuation to that call's command,
  // attribution, ID seed and kept random state, so the chunk passes exactly those.
  const open = locked.continuation;
  if (open !== undefined && (visit || open.commandId !== command.commandId)) {
    throw new WorldContinuationPendingError(command.commandId, open.commandId);
  }
  // Resident acts share the completed chunk’s command ID for journal numbering.
  // Only the incoming command resumes the locked continuation.
  if (resident === undefined && open === undefined && isContinuationCommand(command)) {
    throw new WorldContinuationPendingError(command.commandId, undefined);
  }
  // The rule's receipt identifies the firing independently of when it reaches this partition.
  // Only its kernel input binds the revision protected by the command transaction's lock.
  // An owner that keeps the partition live hands the kernel its live world, so the act decodes and
  // encodes only what it touches; whichever act comes first opens it, which checks the whole state. A
  // visitor's act reads the visitor's place (`visitorPlace`) and stores its clock only with a change of
  // its own. A kernel a test supplies runs on a state of its own, as it always did.
  const live = kernel === executeWorldKernel ? locked.live : undefined;
  let world: LiveWorld | undefined;
  try {
    world = live?.begin(behavior);
  } catch (error) {
    if (!(error instanceof WholeWorldRefused)) throw error;
    // What the kernel answers when it is handed the state whole.
    const { code, path, check } = error.refusal;
    return {
      outcome: "rejected",
      ...(visit && { visitorDenial: "unavailable" }),
      events: [],
      projectionDelta: null,
      stableResult: {
        status: "refused",
        refusal: {
          code: String(code),
          path: String(path),
          ...(check === undefined ? {} : { check: String(check) }),
        },
      },
    };
  }
  // The kernel turns handler exceptions into refusals. Preserve the journal's
  // request for missing evidence so it can retry the step under the same lock.
  const guards = searchMap && propertyGuards(locked, perception?.relationships);
  let pendingRead: { error: unknown } | undefined;
  const guardsFor =
    guards &&
    ((owners: readonly string[]) => {
      try {
        return guards(owners);
      } catch (error) {
        pendingRead = { error };
        throw error;
      }
    });
  /** `trial`: only asks a live world, writing nothing to it. */
  const run: (...args: [...Parameters<WorldKernel>, trial?: true]) => ReturnType<WorldKernel> = (
    input,
    trial,
  ) => {
    const outcome =
      world === undefined
        ? kernel(input)
        : executeWorldKernel(input, {
            mode: "production",
            live: world,
            ...(trial ? { trial } : {}),
          });
    if (pendingRead) throw pendingRead.error;
    // A live world refusing its own state is a defect of the owner's memory.
    if (world && !outcome.ok && outcome.error.path.startsWith("options.live"))
      throw new TypeError("the live world refused its own state");
    return outcome;
  };
  const isRuleCommand = firing !== undefined && command.commandId === ruleCommandId(firing.id);
  const bindLockedRevision =
    isRuleCommand || message !== undefined || locked.branchAuthoringAuthorized === true;
  const kernelCommand =
    open?.record.originCommand ??
    (bindLockedRevision
      ? { ...command, expected: { partitionRevision: headOf(locked).revision } }
      : command);
  const kernelAttribution = open?.record.attribution ?? attribution;
  // Only a server's own command, or a character's proven proposal, acts for the character it names.
  const { callerKind } = request.authorization;
  const asMember =
    (callerKind === "person" || callerKind === "service") && request.byActor !== true;
  const { schedules, randomState } = locked.document;
  // The live header carries the plan, but passage checks also need the parts' current rows.
  const parts = world?.current.structure?.flatMap(({ id, build }) => (build ? [id] : [])) ?? [];
  const residentOffset = resident?.offset;
  const rooms = firing?.spaces ?? resident?.map?.spaceDefinitions;
  const inputOf = (
    kernelCommand: CommandEnvelope<string, unknown>,
    state: WorldState,
  ): WorldKernelInput =>
    ({
      ...(request.route === undefined
        ? {}
        : { authorizedSpaceId: request.authorizedSpaceId ?? request.route.spaceId }),
      partition: {
        schemaVersion: 1,
        partitionId: state.partitionId,
        revision: state.revision,
        state,
      },
      input: { kind: "command", command: kernelCommand },
      simulationTime: state.simulationTime,
      attribution: kernelAttribution,
      policies: {
        schemaVersion: 1,
        policyVersions: { routine: behavior.policy.version },
        policy: behavior.policy,
      },
      pack: {
        schemaVersion: 1,
        packId: behavior.packId,
        packVersion: behavior.packVersion,
        pack: behavior,
      },
      randomState: restoreNamedRandomState(randomState),
      ...(locked.encounters?.beliefs.some((b) => b.plan) && {
        planBeliefs: locked.encounters.beliefs,
      }),
      ...(resident?.answeredCall && { answeredCall: resident.answeredCall }),
      ...(resident?.warned && { warned: resident.warned }),
      ...(locked.encounters?.beliefs.length &&
        perception?.policy.deeds?.encounters?.includes("fetch") && {
          attending: attendingCalls(state, locked.encounterActors ?? [], {
            ...locked.encounters,
            deeds: perception.policy.deeds,
            policy: perception.relationships ?? DEFAULT_RELATIONSHIP_POLICY,
          }),
        }),
      ...(locked.exploreOutcome && { exploreOutcome: locked.exploreOutcome }),
      ...(placementPolicy?.mobility && {
        keepsSpot: (actor: WorldEntity) => keepsSpot(placementPolicy, actor),
      }),
      ids: createDeterministicIdSource({
        commandId: kernelCommand.commandId,
        eventIndex: residentOffset ?? 0,
        randomStream: WORLD_COMMAND_ID_STREAM,
      }),
      schedules,
      policyProposalAuthorized: locked.policyProposalAuthorized,
      ...(locked.branchAuthoringAuthorized
        ? {
            branchAuthoringAuthorized: true,
            branchAuthoringDefinitions: authoringDefinitions,
            branchPriorRule: locked.branchPriorRule,
          }
        : {}),
      ...(locked.livePromotionAuthorized
        ? {
            livePromotionAuthorized: true as const,
            branchPriorRule: locked.branchPriorRule,
            branchAuthoringDefinitions: authoringDefinitions,
          }
        : {}),
      ...(open === undefined ? {} : { continuation: open.record.continuation }),
      // Fixed for the command, like scripted cognition; the kernel binds neither into a continuation.
      ...(learned === undefined ? {} : { learnedCognition: learned }),
      ...(locked.witnessedLead === undefined ? {} : { witnessedLead: locked.witnessedLead }),
      ...((firing?.perceivedEventId || residentOffset !== undefined) && { byCharacter: true }),
      ...(asMember && { asMember: true }),
      ...(otherRooms && { otherRooms }),
      ...(crossing && { crossing }),
      ...(message?.kind === "recall" && { recall: true }),
      ...(placementPolicy &&
        rooms && {
          rooms: characterRooms(
            placementPolicy,
            rooms,
            parts.length ? (live?.glance({ referenced: parts }) ?? state) : state,
          ),
        }),
      ...outOfReach(
        behavior.policy.utility?.wants,
        (id) =>
          world === undefined
            ? state.entities.find((entity) => entity.objectId === id)
            : world.thing(id),
        locked.holdings,
        placementPolicy,
        state.lifts,
      ),
      ...(placementPolicy &&
        (placementPolicy.fastenings ||
          placementPolicy.spaces.some((room) => room.darkWhen) ||
          state.fastenings?.braces.length ||
          state.elements?.waters ||
          state.orders?.length ||
          state.structure?.some((part) => part.build)) && {
          passages: placementPolicy,
        }),
      ...(placementPolicy?.facts?.some((f) => f.fact === "footing" && f.value === "soft") && {
        ground: placementPolicy,
      }),
      ...(placementPolicy?.commons?.voters?.length &&
        kernelCommand.type === "world.advance" && {
          voting: {
            map: {
              ...placementPolicy,
              ...(behavior.policy.ownership && { ownership: behavior.policy.ownership }),
            },
            visitors: (state.visitors ?? []).map((body) => ({
              ...body,
              ...(locked.visitorRoles && { roles: locked.visitorRoles[visitorKey(body)] ?? [] }),
            })),
          },
        }),
      ...orderFacts(state, locked, placementPolicy),
      ...(command.type === "delivery.act" &&
        perception && { deliveryPerception: perception.policy }),
      ...((command.type === "shop.pay" || hasBuyingWork(behavior.policy)) &&
        perception && { salePerception: perception.policy }),
      ...(searchMap && {
        search: {
          map: searchMap,
          perception: perception?.policy,
          guardsFor,
        },
      }),
    }) as unknown as WorldKernelInput;
  // On a live world, `state` names its version and holds only its own fields until read whole.
  let state = world?.current ?? locked.document.state;
  const playerPolicy = visit?.installed.policy ?? placementPolicy;
  const playerClock = playerPolicy?.playerNeeds;
  let moved = false;
  if (open === undefined && runAt !== undefined && runAt > state.simulationTime) {
    // Even a plain time.advanced can settle exposure or a ballot. A header-only jump
    // would lose that change and leave replay without its cause.
    if (playerClock || state.commons?.proposals.some(({ closesAt }) => BigInt(closesAt) <= runAt))
      throw new WorldTimeWorkPendingError(runAt);
    // A pure lazy advance probes the span: with only `time.advanced` in it, no boundary lies there
    // and the command's own events carry canonical time to `runAt`.
    const probe = run(
      inputOf(
        {
          ...command,
          commandId: decodeOpaqueId(`${command.commandId}:time`, "CommandId"),
          type: "world.advance",
          expected: { partitionRevision: state.revision },
          payload: {
            schemaVersion: 1,
            targetTime: runAt,
            ...DUE_WORK_ADVANCE_BUDGET,
            lazy: true,
          },
        } as CommandEnvelope<string, unknown>,
        state,
      ),
      true,
    );
    // Work due by then is pending too, though a lazy advance passes over it: another writer may
    // have left some since `runAt` was decided.
    if (
      !probe.ok ||
      probe.result.events.some(
        (event) => event.type !== "time.advanced" || event.payload.ballots,
      ) ||
      schedules.some((item) => item.dueAt <= runAt)
    )
      throw new WorldTimeWorkPendingError(runAt);
    world?.moveClock(runAt as SimTimeMs);
    state = world?.current ?? createWorldState({ ...state, simulationTime: runAt as SimTimeMs });
    moved = true;
  }
  const basis = world?.version() ?? versionOf(state);
  // The kernel knows the things of this place; the world's record, those of every other.
  const named = locked.nameTaken && namedByCommand(command);
  if (named && thingsOf(basis)(named.id) === undefined)
    return {
      outcome: "rejected",
      events: [],
      projectionDelta: null,
      stableResult: {
        status: "refused",
        refusal: { code: "precondition-failed", path: named.path, check: "place.name-taken" },
      },
    };
  // The cadence belongs to the routed room, including residents who witnessed nothing.
  const present = () => {
    const room = request.route?.spaceId;
    if (!room || !world || !perception) return {};
    const declared = declaredActors(perception.policy);
    const ids = world
      .occupants(room)
      .filter((id) => declared.has(id))
      .sort();
    return { perceiverSpaces: new Map(ids.map((id) => [id, room])) };
  };
  if (visit) {
    const seeds =
      live && visitorPlace(visit, request, behavior.policy, locked, state, perception?.policy);
    state = live && seeds ? live.place(seeds) : basis.state();
    const senses = locked.visitorSenses ?? emptyVisitorSenses;
    const shared = locked.sharedWorld === true || (live?.visitors ?? visitorsOf(state)).shared();
    const append = runVisit(
      visit,
      request,
      locked,
      attribution,
      behavior,
      state,
      senses,
      perception,
      shared,
    );
    return append.perceptions ? { ...append, ...present() } : append;
  }
  const readPlace = (seeds: PlaceSeeds) => live?.glance(seeds) ?? basis.state();
  // Without standing sounds the command has no listener roster or locked sense list.
  const placed =
    placementPolicy && command.type === "containment.put"
      ? thingsOf(basis)((command.payload as { objectId: string }).objectId)
      : undefined;
  const beforePlacement =
    placed?.burning && perception?.policy.actors.length
      ? readPlace({
          things: [placed.objectId],

          localInteraction: true,
          personas: authorityDecision.inputs.personaId ? [authorityDecision.inputs.personaId] : [],
        })
      : undefined;
  const possessions = locked.holdings?.possessions ?? [];
  const facts = firing?.facts ?? resident?.map?.facts;
  const map = placementPolicy && {
    ...placementPolicy,
    ...(facts && { facts }),
    spaceDefinitions: rooms ?? places?.spaces ?? [],
  };
  const actor = attribution.effectiveActorId;
  const among = map && actor !== undefined && actsAmongPeople(command.type);
  const personas = liftingPersonas(state);
  const people = among && {
    policy: {
      ...map,
      ...withAmounts(map, behavior.policy.amounts, readPlace({ things: [actor], personas })),
    },
    possessions,
    ...(locked.visitorRoles && { roles: locked.visitorRoles }),
  };
  // What bears a thing with others takes only that and its own along, which the kernel works out.
  const bears =
    among &&
    state.lifts !== undefined &&
    borneBy(readPlace({ things: [actor], personas }), {
      kind: "character",
      objectId: decodeOpaqueId(actor, "ObjectId"),
    }) !== undefined;
  const going =
    (command.type === "character.go" || command.type === "place.depart") &&
    map &&
    !bears &&
    message?.kind !== "recall"
      ? alongWith(
          command,
          thingsOf(basis),
          (seeds) => readPlace({ ...seeds, referenced: parts }),
          possessions,
          map,
          behavior.policy.amounts,
        )
      : { along: [] };
  if (going === undefined)
    return {
      outcome: "rejected",
      events: [],
      projectionDelta: null,
      stableResult: {
        status: "refused",
        refusal: { code: "precondition-failed", path: "payload.toSpaceId" },
      },
    };
  const input = {
    ...inputOf(kernelCommand, state),
    ...(going.along.length > 0 && { along: going.along }),
    ...("residentExit" in going && { residentExit: going.residentExit }),
    ...(people && { people }),
  };
  const outside =
    open === undefined && message?.kind !== "recall"
      ? outsideRoom(input, thingsOf(basis), places?.spaces)
      : undefined;
  if (outside !== undefined)
    return {
      outcome: "rejected",
      events: [],
      projectionDelta: null,
      stableResult: {
        status: "refused",
        refusal: { code: "precondition-failed", path: outside, check: "place.other-room" },
      },
    };
  // The lazy time probe above never commits its drafts. Only the real command retains inputs.
  const committedInput = locked.physicalBranch
    ? input
    : { ...input, retainUtilityInputs: true as const };
  let outcome =
    locked.utilityAnswer !== undefined
      ? replayUtilityCommand(committedInput, locked.utilityAnswer, run)
      : run(committedInput);
  if (!outcome.ok && message && crossing) {
    const { code, check } = outcome.error;
    // The place cannot hold who has come, so it says so and they go back. Whoever goes back has a
    // place there.
    if (message.kind === "arrive")
      outcome = run({
        ...committedInput,
        crossing: { ...crossing, refuse: String(check ?? code) },
      });
  }
  if (!outcome.ok) {
    const { code, path, check } = outcome.error;
    const refused = {
      path: String(path),
      ...(check === undefined ? {} : { check: String(check) }),
    };
    const reason =
      describeOwnershipRefusal(
        behavior.policy.ownership,
        kernelCommand.payload,
        refused,
        state,
        asMember ? { personaId: kernelAttribution.personaId } : kernelAttribution,
      ) ?? describeTendingRefusal(behavior.policy, kernelCommand, refused, state);
    return {
      outcome: "rejected",
      events: [],
      stableResult: {
        status: "refused",
        refusal: {
          code: String(code),
          path: String(path),
          ...(check === undefined ? {} : { check: String(check) }),
          ...(reason === undefined ? {} : { reason }),
        },
      },
      projectionDelta: null,
    };
  }
  const result = outcome.result;
  const roused =
    !locked.physicalBranch &&
    rousedIn(locked, placementPolicy, result.events, {
      from: basis.current().simulationTime,
      to: (world === undefined ? result.state : world.current).simulationTime,
      // Only the world's own advance may step to an earlier moment instead, and only as it begins.
      through:
        command.type === "world.advance" && open === undefined
          ? (command.payload as { readonly targetTime: bigint }).targetTime
          : undefined,
    });
  if (
    locked.utilityAnswer === undefined &&
    pick &&
    !locked.physicalBranch &&
    !previewAccounting &&
    result.utilityDecisions
  ) {
    // The journal commits a dispatch claim before provider I/O. Only a changed action invalidates
    // the remaining trial menus. Each new trial starts with fresh random and ID sources.
    // The trials run after the step, when the live world may have moved on: on a state of their own.
    const initial = result.utilityDecisions;
    throw new UtilityPrepared(async () => {
      let trial = initial;
      const answers: UtilityAnswer[] = [];
      const decisions: UtilityDecisionResolution[] = [];
      while (answers.length < trial.length) {
        const subject = trial[answers.length]!;
        const answer = await pick(subject);
        const record = resolveLiveDecision(subject.record, answer);
        answers.push(typeof answer === "object" && answer !== null ? record : answer);
        if (record.choice !== record.fallback) {
          const next = kernel({
            ...inputOf(kernelCommand, basis.state()),
            utilityAnswers: answers,
          });
          if (
            !next.ok &&
            next.error.code === "invalid-input" &&
            next.error.path === "payload.maxEvents"
          ) {
            // The alternative cannot fit even the first dispatch. Keep the previous valid trial.
            answers[answers.length - 1] = undefined;
            decisions.push({ ...subject, record: { ...subject.record, status: "invalid" } });
            continue;
          }
          if (!next.ok || !next.result.utilityDecisions) throw new Error("Utility trial failed");
          trial = next.result.utilityDecisions;
          const changed = trial[answers.length - 1];
          if (!changed) throw new Error("Utility trial mismatch");
          decisions.push(changed);
        } else decisions.push({ ...subject, record });
      }
      return decisions;
    }, pick.recorded !== undefined);
  }
  const { gone, walkers } = goneTogether(result.events, () => result.place ?? basis.state());
  const possessionChange =
    locked.holdings?.possessions.length &&
    changesPossessions(
      live === undefined || world === undefined
        ? everyThing(basis.state(), result.state)
        : possessionsAndChanges(live, world, locked.holdings),
      thingsOf(basis),
      locked.holdings,
      gone,
      request.command.type === "world.advance",
    );
  if (
    possessionChange ||
    (placementPolicy?.mobility &&
      exceedsMobilityCeiling(
        [
          ...(live === undefined ? thingPairs(state, result.state) : changedThings(live)),
          ...departedPairs(result.events),
        ],
        placementPolicy,
        walkers,
      ))
  )
    return {
      outcome: "rejected",
      events: [],
      projectionDelta: null,
      stableResult: {
        status: "refused",
        refusal: {
          code: "precondition-failed",
          path: "payload",
          check: possessionChange ? "containment.possession" : "containment.mobility",
        },
      },
    };
  // Receipt-owned evidence is committed atomically with this chunk, never rebuilt on inspection.
  const drafts = result.decisionDrafts.filter((draft) => draft.kind === "routine");
  locked.checkDecisionActors?.(drafts.map(({ decision }) => decision.objectId));
  const contacts = playerClock?.harmSteps
    ? bindPhysicalContacts(result.events, request, residentOffset ?? 0)
    : undefined;
  const elapsed =
    playerClock &&
    result.events.length &&
    (contacts || result.events.at(-1)!.simulationTime > basis.current().simulationTime)
      ? settlePlayerClock(
          basis.state(),
          contacts ?? result.events,
          behavior.policy,
          request,
          playerClock,
          residentOffset ?? 0,
          playerPolicy?.bodies,
        )
      : undefined;
  // Retain the kernel's own rows for everything outside the visitor clock.
  const settledState =
    elapsed && createWorldState({ ...(world?.state ?? result.state), visitors: elapsed.visitors });
  if (settledState && world) world.adopt(settledState);
  const recorded = elapsed?.events ?? contacts ?? result.events;
  const events = recorded.map((event, index) =>
    draftOf(
      request,
      attribution,
      event,
      (residentOffset ?? 0) + index,
      recorded,
      firing,
      message?.eventId,
      resident?.response,
    ),
  );
  const dispatches = worldReactionDispatches(request, events);
  const prefixes = previewPrefix as readonly {
    fromRevision: string;
    decisionTraces: { drafts: unknown };
    previewRandomDraws: { before: string; after: string };
    previewDispatchIntents: ReturnType<typeof countDispatchIntents>;
  }[];
  const retainedDrafts = [
    ...prefixes.flatMap(
      (prefix) => decodeCanonicalNode(prefix.decisionTraces.drafts) as typeof drafts,
    ),
    ...drafts,
  ];
  const traces = canonicalDocument(retainedDrafts);
  const dispatchCounts = countDispatchIntents(dispatches);
  for (const prefix of prefixes)
    for (const channel of Object.keys(dispatchCounts) as (keyof typeof dispatchCounts)[])
      dispatchCounts[channel] += prefix.previewDispatchIntents[channel];

  const fuel =
    placementPolicy && perception?.policy.actors.length
      ? // The kernel's place can omit bodies whose elapsed vitals are in the recorded events.
        fuelChanges(recorded, thingsOf(basis), () =>
          elapsed ? basis.state() : (result.place ?? basis.state()),
        )
      : [];
  const sensory =
    placementPolicy &&
    (placementPolicy.standingSounds?.length || placed?.burning || fuel.length) &&
    events.length &&
    (locked.visitorListeners?.length || perception?.policy.actors.length)
      ? settlePhysicalSounds({
          policy: placementPolicy,
          before: thingsOf(basis),
          assignments: basis.current(),
          ...(beforePlacement && { beforePlacement }),
          fuel,
          senses:
            locked.visitorSenses ??
            (placed?.burning
              ? { ...emptyVisitorSenses, burning: [placed.objectId] }
              : emptyVisitorSenses),
          listeners: locked.visitorListeners ?? [],
          ...(perception && { perceivers: perception.policy }),
          occupants: (room) =>
            world ? world.occupants(room) : observerCandidates(result.state.entities, { room }),
          commandId: command.commandId,
          firstEventIndex: (residentOffset ?? 0) + events.length,
          principalId: request.authorization.principalId,
          ...(authorityDecision.inputs.personaId && authorityDecision.inputs.worldMembershipId
            ? {
                personaId: authorityDecision.inputs.personaId,
                worldMembershipId: authorityDecision.inputs.worldMembershipId,
              }
            : {}),
          action: {
            kind:
              command.type === "containment.put"
                ? "placeInContainer"
                : command.type === "containment.remove"
                  ? "removeFromContainer"
                  : "referee",
            after: thingsOf(world?.version() ?? versionOf(result.state)),
          },
        })
      : undefined;
  if (sensory && !sensory.ok) throw new TypeError("Physical sound settlement failed");
  const journalEvents = sensory?.events.length
    ? [...events, ...sensory.events.map((draft) => ({ ...events[events.length - 1]!, ...draft }))]
    : events;
  verifyJournalRequest({ ...request, events: journalEvents }, JOURNAL_EVENT_REGISTRY);
  // Private cognition is fixed at birth and stored apart (`partition_cognition`), so the state written
  // below never carries it; a kernel that changed it would lose that change, which is a defect.
  const before = world === undefined ? locked.document.state : basis.current();
  const after = world?.current ?? settledState ?? result.state;
  if (
    after.scriptedCognition !== before.scriptedCognition &&
    encodePartitionCognition(after)?.cognitionHash !==
      encodePartitionCognition(before)?.cognitionHash
  )
    throw new TypeError("the kernel changed private cognition");
  // Time moves only with an event: a command that wrote none leaves the stored time alone.
  const unmoved = moved && events.length === 0;
  const beside = {
    schedules: result.schedules,
    randomState: serializeNamedRandomState(result.updatedRandomState),
  };
  const commit = live?.encode(beside, unmoved);
  const stepped = commit
    ? undefined
    : { ...beside, state: unmoved ? locked.document.state : after };
  const next = commit?.state ?? encodePartitionState(stepped!);
  if (!result.complete && result.continuation === undefined) {
    throw new TypeError("an incomplete kernel result omitted its continuation");
  }
  const continuation =
    result.complete || result.continuation === undefined
      ? null
      : encodeWorldContinuation({
          originCommand: kernelCommand,
          attribution: kernelAttribution,
          chunk: (open?.record.chunk ?? 0) + 1,
          ...(open?.record.line !== undefined && { line: open.record.line }),
          continuation: settledState
            ? settledContinuation(result.continuation, settledState, result.schedules)
            : result.continuation,
        });
  const append: WorldCommandAppend = {
    outcome: "committed",
    events: journalEvents,
    dispatches,
    stableResult: {
      status: "committed",
      revision: next.revision.toString(),
      simulationTime: next.simulationTime.toString(),
      complete: result.complete,
      eventCount: events.length,
      ...(sensory?.changes.length ? { soundChanges: sensory.changes } : {}),
      stateHash: next.stateHash,
    },
    projectionDelta: {
      fromRevision: locked.revision.toString(),
      toRevision: next.revision.toString(),
      ...(previewRoots ? { previewRootCommands: previewRoots } : {}),
      ...(previewAccounting && result.complete
        ? {
            // An eventless checkpoint still has an exact historical partition position.
            ...(events.length === 0
              ? { previewCoveredSequence: locked.coveredHeadSequence.toString() }
              : {}),
            ...(previewStartRevision ? { previewFromRevision: previewStartRevision } : {}),
            previewDispatchIntents: dispatchCounts,
            previewRandomDraws: {
              before: prefixes[0]?.previewRandomDraws.before ?? totalRandomDraws(input.randomState),
              after: totalRandomDraws(result.updatedRandomState),
            },
          }
        : {}),
      ...(result.utilityDecisions && !locked.physicalBranch && !previewAccounting
        ? { utilityDecisions: encodeUtilityDecisions(result.utilityDecisions) }
        : {}),
      decisionTraces: {
        drafts: traces.node,
        hash: sha256Hex(traces.bytes),
      },
    },
    state: next,
    ...(stepped && { after: stepped }),
    ...(commit === undefined ? {} : { rowChanges: commit.rowChanges }),
    schedules: scheduleChanges(locked.schedules, next.schedules),
    continuation,
    // The kernel keeps one routine draft per dispatched input, the quantity `maxInputs` bounds.
    inputs: drafts.length,
    ...graphOf(events, result.events, basis),
    startingThings: thingsBefore(result.events, thingsOf(basis)),
    cognitionReads: routineCognitionReads(
      drafts.map((draft) => draft.decision),
      before.scriptedCognition,
      learned,
    ),
    ...(result.utilityInputs
      ? { utilityInputs: encodeUtilityInputs(result.utilityInputs, drafts.length) }
      : {}),
    ...(perception === undefined
      ? {}
      : {
          perceptions: commandPerceptions(
            perception,
            // As for fuel above: the kernel's place can omit the bodies the elapsed vitals name.
            elapsed ? basis.state() : (result.place ?? basis.state()),
            after,
            journalEvents,
            command.commandId,
          ),
          ...present(),
        }),
  };
  return roused ? wakened(request, locked, roused, after.simulationTime, append) : append;
}

function isContinuationCommand(command: CommandEnvelope<string, unknown>): boolean {
  return command.commandId.startsWith(`${TRUSTED_ID_PREFIX}continue:`);
}
