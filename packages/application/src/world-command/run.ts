import { DEFAULT_DEED_POLICY, decodeOpaqueId, type ObjectId } from "@clockgrove/contracts";
import {
  createWorldState,
  findEntity,
  type LearnedCognition,
  observerCandidates,
  placeOfSpace,
  type VisitorIdentity,
} from "@clockgrove/domain";
import {
  answerRecall,
  type BeliefPolicy,
  DEFAULT_RELATIONSHIP_POLICY,
  declaredActors,
  executeWorldKernel,
  gamesMayStop,
  type HoldingsRead,
  holdingsRead,
  leadInvitation,
  learningOn,
  perceptionIdOf,
  pursuersOf,
  visitorsOf,
  withAmounts,
  withDealEvidence,
  withOwners,
  withSharedWorld,
  worldLearnedCognition,
} from "@clockgrove/kernel";
import { isTrustedId } from "../authority-decision.js";
import { CanonicalNodeError, decodeCanonicalNode } from "../canonical-node.js";
import { HOLDINGS_READ, RULE_CONTROL_CHANGED } from "../event-registry.js";
import { READ_HOLDINGS } from "../holdings-read.js";
import type { JournalExecuteRequest } from "../journal.js";
import { computePayloadHash } from "../journal-verification.js";
import { PartitionStateIntegrityError } from "../partition-state.js";
import { checkSpeechAudience } from "../personal-details.js";
import { decodeUtilityDecisions, encodeUtilityDecisions } from "../replay.js";
import type { RuleControl } from "../rule-controls.js";
import { BranchRefusedError } from "../timeline-branches.js";
import {
  CLOCK_POLICY_CHANGED,
  type ClockCommand,
  clockChange,
  decodeTimelineClockPolicy,
  followedClockPolicy,
  isWorldClockControl,
  SET_PLACE_SPEED,
  transitionTimelineClockPolicy,
} from "../timeline-clock.js";
import type { VisitorAct } from "../visitor/act.js";
import { refused } from "../visitor/act.js";
import { type EndedPlayer, endingOf, leavesForGood } from "../visitor/ending.js";
import {
  VISITOR_COMMONS,
  VISITOR_DECISION,
  VISITOR_ENDED,
  VISITOR_MOBILITY,
  VISITOR_USE,
} from "../visitor/events.js";
import {
  RefereePrepared,
  undoActionOf,
  VISITOR_MOVE,
  withBrought,
} from "../visitor/families.list.js";
import { handsMap } from "../visitor/mobility.js";
import { exitDestinations } from "../visitor/names.js";
import { actionOf, isRecord } from "../visitor/reading.js";
import { isResidentEvidence } from "../visitor/senses.js";
import { admitVisitorAct, isVisitorCommand } from "../visitor-command.js";
import { withPlayer } from "./arriving.js";
import { actsAmongPeople } from "./changes.js";
import { withDoorWitnesses } from "./door-witnesses.js";
import { meetResidents } from "./encounters.js";
import {
  GamesUnreadError,
  PlaceMessageRefusedError,
  TrustedCommandIdRefusedError,
  UtilityPrepared,
  WorldBehaviorMismatchError,
} from "./errors.js";
import { CharactersPrepared } from "./game-character.js";
import { type GameResponse, refusedAfterTheEnd, withGames } from "./games.js";
import { withHoldings } from "./holdings.js";
import { runKernel, WORLD_INPUT_ELSEWHERE } from "./kernel-step.js";
import type { PlaceMessage } from "./place-message.js";
import { withoutChoices } from "./play-time.js";
import { watchQuotes } from "./quotes.js";
import { appendControl, type ControlRecord, headOf, worldReactionDispatches } from "./record.js";
import { decideEncounter } from "./resident-decision.js";
import { playResidents } from "./resident-play.js";
import { withRounds } from "./rounds.js";
import { previewStakes } from "./stakes.js";
import { withStanding } from "./standing.js";
import type {
  LearnedReadFailure,
  LockedPartitionState,
  StoredLearnedCognition,
  UtilityPick,
  WorldCommandAppend,
  WorldCommandPorts,
  WorldCommandRequest,
  WorldCommandResult,
  WorldCommandStep,
  WorldCommandValue,
} from "./types.js";
import { undoneElsewhere } from "./undone-elsewhere.js";
import { meetingWitnesses, visitorAnswer, withdrawGone } from "./visit.js";

type InstalledPolicy = NonNullable<WorldCommandPorts["visitors"]>["policy"] | undefined;

/** Runs a client or trusted world command. Callers decide which command IDs they may use. */
export async function runWorldCommand(
  request: WorldCommandRequest,
  ports: WorldCommandPorts,
  ruleControl?: RuleControl,
  changesetId?: string,
  /** The brought thing the world itself takes out, its media item gone. */
  goneThing?: ObjectId,
  /** The installed policy, once a control's step asked for it (`GamesUnreadError`). */
  asked?: Readonly<{ policy: InstalledPolicy }>,
): Promise<WorldCommandResult> {
  const { authorization, command, commandBytes, route, authorityDecision } = request;
  const visit =
    authorityDecision.outcome === "allow" && isVisitorCommand(command.type)
      ? admitVisitorAct(request, ports.visitors)
      : undefined;
  // Whether residents perceive what the visitor does by this command. An act that carries another is
  // perceived as that one is.
  const {
    family,
    command: { type },
  } = visit?.carried ?? { family: visit?.family, command };
  const decision =
    !!ports.visitors?.policy.residentDecisions?.length &&
    (visit?.family.id === "decisions" || type === "visitor.move" || type === "visitor.join");
  const tellingVote =
    family?.id === "commons" &&
    actionOf(visit?.carried?.command.payload ?? command.payload)?.kind === "tell-vote";
  const seen =
    tellingVote ||
    decision ||
    family?.perceived === true ||
    family?.perceived?.includes(type) === true;
  const kernel = ports.kernel ?? executeWorldKernel;
  const readsHoldings = command.type === READ_HOLDINGS;
  const behavior =
    authorityDecision.outcome === "allow" &&
    request.clockCommand === undefined &&
    ruleControl === undefined &&
    request.placeMessage?.kind !== "clock" &&
    !readsHoldings &&
    goneThing === undefined
      ? await ports.behavior.behaviorFor({
          tenantId: command.target.tenantId,
          worldId: command.target.worldId,
          timelineId: command.target.timelineId,
        })
      : undefined;
  const goes = behavior !== undefined && actsAmongPeople(command.type);
  const { placeMessage } = request;
  const places = behavior?.policy?.places ?? [];
  const leaves =
    behavior?.policy?.places !== undefined &&
    (command.type === "character.go" ||
      command.type === "place.depart" ||
      command.type.startsWith("surface."));
  const worldScope = {
    tenantId: command.target.tenantId,
    worldId: command.target.worldId,
    timelineId: command.target.timelineId,
  };
  const installed =
    asked?.policy ??
    ports.visitors?.policy ??
    (behavior !== undefined && visit === undefined
      ? await ports.behavior.visitorPolicyFor?.()
      : undefined);
  const placementPolicy = visit === undefined && behavior !== undefined ? installed : undefined;
  const pursuers = installed && pursuersOf(installed).length > 0;
  const recalledArrival = placeMessage?.kind === "arrive" && placeMessage.crossing.departure.recall;
  const timedMap =
    placementPolicy &&
    (recalledArrival ||
      placementPolicy.playerNeeds?.dangers?.some((d) => d.residents) ||
      placementPolicy.playerNeeds?.harmSteps?.deepWater ||
      placementPolicy.playerNeeds?.harmSteps?.collapse ||
      placementPolicy.workActs?.length ||
      pursuers ||
      placementPolicy.residentRounds?.length ||
      behavior?.policy?.utility?.work ||
      placementPolicy.structure);
  // The world's own command settles a sealed round, whose orders are its players' acts.
  const sealed = installed?.games?.some((game) =>
    game.turns?.phases.some(({ rule }) => rule === "sealed"),
  );
  const deadline = command.type === "world.game-deadline" && isTrustedId(command.commandId);
  const settles = deadline && sealed;
  const deadlineActs =
    settles || (deadline && installed?.games?.some((game) => game.turns?.characters?.length));
  const spaces =
    goes || timedMap || leaves || deadlineActs
      ? (ports.visitors?.spaceDefinitions ?? (await ports.behavior.spacesFor?.()))
      : undefined;
  const facts =
    goes ||
    timedMap ||
    deadlineActs ||
    placementPolicy?.standingSounds?.length ||
    (placeMessage && "crossing" in placeMessage && installed?.carrying) ||
    (placementPolicy &&
      (command.type === "containment.put" ||
        leaves ||
        placeMessage ||
        (command.type === "world.advance" &&
          placementPolicy.entities.some((item) => item.manner?.heeds?.includes("go")))))
      ? (ports.visitors?.facts ?? (await ports.behavior.visitorFactsFor?.()))
      : undefined;
  const games =
    visit || behavior || installed?.games?.length || installed?.holdings?.length
      ? installed
      : undefined;
  // Controls can end battles too. Read their threshold before taking the command lock.
  const battles = games?.playerNeeds?.harmSteps?.battles?.length;
  const criticalHealth =
    battles && authorityDecision.outcome === "allow"
      ? (behavior ?? (await ports.behavior.behaviorFor(worldScope))).policy.wellbeing
          ?.criticalHealth
      : undefined;
  // A control of the clock or the rules is an event of the world too, and may start a game or end
  // one. It reads no pack, so its step asks for the games of a world that has any.
  const unread =
    behavior === undefined && installed === undefined && asked === undefined
      ? ports.behavior.visitorPolicyFor
      : undefined;
  // Any act may set off another player's standing one, which residents may perceive.
  const perceives = behavior !== undefined || games !== undefined;
  const declared = perceives ? await ports.perception?.policyFor(worldScope) : undefined;
  // Recovery may be catching up a joint carry even when this command did not lift anything.
  const liftMap = declared?.liftMap ?? installed;
  const liftFacts =
    declared && liftMap
      ? (ports.visitors?.facts ?? facts ?? (await ports.behavior.visitorFactsFor?.()))
      : undefined;
  const perception =
    declared && liftMap
      ? { ...declared, liftMap: { ...liftMap, ...(liftFacts && { facts: liftFacts }) } }
      : declared;
  const advances = games?.games?.some((game) =>
    game.turns?.phases.some((phase) => "advance" in phase && phase.advance),
  );
  const mayStop =
    (gamesMayStop(games?.games) || advances === true) && (await ports.mayStop?.()) === true;
  const beliefs =
    perception !== undefined ? await ports.perception?.beliefPolicyFor?.(worldScope) : undefined;
  const personal =
    behavior?.policy.shops?.trustTerms?.length ||
    (behavior?.policy.trading?.deliveryRules?.length &&
      actionOf(visit?.carried?.command.payload ?? command.payload)?.kind === "delivery-offer");
  const relationships =
    perception !== undefined || personal
      ? await ports.perception?.relationshipPolicyFor?.(worldScope)
      : undefined;
  const perceived =
    perception === undefined
      ? undefined
      : {
          policy: perception,
          ...(beliefs === undefined ? {} : { beliefs }),
          ...(relationships === undefined ? {} : { relationships }),
        };
  // A decision reads its actor's learned cognition only in a world whose declared actors learn: one
  // that declares perception and does not opt out of learning. The playground declares no perception.
  const members = perception && declaredActors(perception);
  const learns =
    beliefs?.learning && members
      ? (id: string) => members.has(id) && learningOn(beliefs, id)
      : undefined;
  const decides =
    behavior && (!visit || (decision && !family?.unlearned?.includes(type))) && learns;
  const journalRequest: JournalExecuteRequest = {
    authorization,
    command,
    commandBytes,
    route,
    authorityDecision,
    events: [],
    dispatches: [],
    stableResult:
      authorityDecision.reasonCode === undefined
        ? null
        : { status: "denied", reasonCode: authorityDecision.reasonCode },
    projectionDelta: null,
    ...(places.length > 1 && family?.id === "recalling" && { recallElsewhere: true as const }),
    ...(request.writing && { writing: request.writing }),
    ...(places.length > 1 &&
      undoActionOf(command.type, command.payload) && { everyPlace: true as const }),
    ...(request.inLine && "turn" in request.inLine && { waitingTurn: true as const }),
    ...(request.undoLine !== undefined && { undoLine: request.undoLine }),
    ...(request.byActor && { byActor: true }),
    ...(request.ruleFiringId && { ruleFiringId: request.ruleFiringId }),
    ...(request.authorizedSpaceId && { authorizedSpaceId: request.authorizedSpaceId }),
  };
  const fields = command.payload;
  const recipientId = command.attribution.effectiveActorId;
  const invitation = leadInvitation(command.type, fields);
  const lead =
    invitation && recipientId
      ? {
          ...invitation,
          recipientId,
          perceptionId: perceptionIdOf(`${invitation.invitationId}:event:0`, recipientId),
        }
      : undefined;
  // Round clocks need not coincide with a utility decision or the visitor's room.
  const walkers = placementPolicy?.residentRounds?.filter(
    (round) => round.attendAtConfidence !== undefined,
  );
  const encounters =
    learns &&
    (walkers?.length ||
      type === "social.tell" ||
      tellingVote ||
      (perception?.deeds &&
        (family?.id === "asking" ||
          perception.deeds.encounters?.some((c) => c === "tell" || c === "warn" || c === "fetch"))))
      ? learns
      : undefined;
  const fetchHelp = encounters && installed && perception?.deeds?.encounters?.includes("fetch");
  const meetingSpaces = fetchHelp
    ? (spaces ?? ports.visitors?.spaceDefinitions ?? (await ports.behavior.spacesFor?.()))
    : undefined;
  const meetingFacts = fetchHelp
    ? (facts ?? ports.visitors?.facts ?? (await ports.behavior.visitorFactsFor?.()))
    : undefined;
  // A command can also settle a sealed choice, standing work or a resident round.
  const guards =
    (family?.checksGuards ||
      sealed ||
      installed?.workActs?.length ||
      (timedMap && placementPolicy?.residentRounds?.length)) &&
    beliefs &&
    perception?.deeds?.encounters?.includes("guard")
      ? learns
      : undefined;
  const meeting =
    encounters &&
    ((locked: LockedPartitionState, dueActors: readonly string[]) => {
      const state = locked.document.state;
      // The partition route can differ from every room inside it. A clock step
      // starts with the residents scheduled to act, including on continuation.
      const rooms = new Set<string>();
      if (locked.visitorAnchor) rooms.add(locked.visitorAnchor);
      else
        for (const id of dueActors) {
          if (!encounters(id)) continue;
          const room = findEntity(state.entities, id)?.spaceId;
          if (room) rooms.add(room);
        }
      const inRoom = (room: string) =>
        observerCandidates(state.entities, { room }).filter(encounters);
      const holders = meetingWitnesses(journalRequest, locked, perception!, ports.visitors, () =>
        [...rooms].flatMap(inRoom),
      ).filter(encounters);
      const actors = new Set(holders);
      if (
        type === "social.tell" &&
        command.attribution.effectiveActorId &&
        encounters(command.attribution.effectiveActorId)
      )
        actors.add(command.attribution.effectiveActorId);
      for (const round of walkers ?? []) {
        if (!encounters(round.actorId)) continue;
        const room = findEntity(state.entities, round.actorId)?.spaceId;
        if (room) for (const id of inRoom(room)) actors.add(id);
      }
      // Residents where a visitor walks in may have someone to warn them of.
      if (
        type === VISITOR_MOVE &&
        installed &&
        personaId &&
        perception?.deeds?.encounters?.includes("warn")
      )
        for (const room of rooms)
          for (const to of exitDestinations(
            {
              policy: installed,
              anchor: decodeOpaqueId(room, "SpaceId"),
              personaId,
              world: state,
              behavior: behavior!.policy,
            },
            isRecord(fields) ? fields.exit : undefined,
          ))
            for (const id of inRoom(to)) actors.add(id);
      if (fetchHelp && holders.length && family?.id !== "speech")
        for (const room of rooms)
          for (const exit of installed?.spaces.find((s) => s.id === room)?.exits ?? [])
            for (const helper of inRoom(exit.to)) actors.add(helper);
      // A pickup may need a helper's ties. It cannot ask a helper outside sight for beliefs.
      const action = actionOf(fields)?.kind;
      const all = [...actors].sort();
      return {
        holders:
          action === "pickup" || action === "removeFromContainer"
            ? [
                ...new Set([
                  ...holders,
                  ...(walkers ?? []).map((r) => r.actorId).filter(encounters),
                ]),
              ]
            : all,
        actors: all,
      };
    });
  const personaId = command.attribution.personaId;
  const discretion =
    family?.id === "discretion" &&
    learns &&
    isRecord(fields) &&
    typeof fields.characterId === "string" &&
    learns(fields.characterId) &&
    personaId &&
    perception?.deeds?.encounters?.some((choice) => choice === "tell" || choice === "warn")
      ? { actors: [fields.characterId], personaId }
      : undefined;
  const deals =
    personal && perception?.actors.length
      ? {
          actors: perception.actors,
          ...(visit && personaId && { personaId }),
        }
      : undefined;
  const learning =
    request.clockCommand === undefined &&
    (meeting || decides || guards || discretion || lead || deals)
      ? {
          actorIds: [],
          ...(decides && { decides }),
          ...(command.type === "world.advance" &&
            isRecord(fields) &&
            typeof fields.targetTime === "bigint" && { through: fields.targetTime }),
          ...(meeting && { meeting }),
          ...(deals && { deals }),
          ...(discretion && { discretion }),
          ...(guards && { guardsProperty: guards }),
          ...(behavior?.policy?.utility?.wants && visit === undefined
            ? { possessions: true as const }
            : {}),
          ...(lead ? { lead } : {}),
        }
      : undefined;
  let pick: UtilityPick | undefined;
  const pickFor = ({ clockPolicy }: LockedPartitionState) => {
    const { journal } = ports;
    const utility = behavior?.policy.utility;
    if (!utility || !journal.recordUtilityAnswer) return pick;
    if (clockPolicy?.time !== "play") pick ??= ports.utilityRun?.(utility);
    else if (journal.recordedUtilityDecisions)
      pick ??= ports.lateUtilityRun?.(utility, {
        commandId: command.commandId,
        recordedBy: async (commandId) => {
          const recorded = await journal.recordedUtilityDecisions?.(journalRequest, commandId);
          return recorded ? decodeUtilityDecisions(recorded) : undefined;
        },
      });
    return pick;
  };
  let decided: unknown;
  let told: Readonly<{ holdings: HoldingsRead; sequence: bigint }> | undefined;
  const installedBehavior = behavior;
  const execute = () =>
    ports.journal.executeWorldCommand(
      journalRequest,
      inItsWorld((locked) => {
        const behavior =
          personal && installedBehavior
            ? {
                ...installedBehavior,
                policy: withDealEvidence(installedBehavior.policy, {
                  policy: relationships ?? DEFAULT_RELATIONSHIP_POLICY,
                  deeds: perception?.deeds ?? DEFAULT_DEED_POLICY,
                  beliefs: locked.deals?.beliefs ?? [],
                  relationships: locked.deals?.relationships ?? [],
                }),
              }
            : installedBehavior;
        const residents = behavior && installed?.games?.some((game) => game.turns?.characters);
        if (
          (placeMessage?.kind === "recall" ||
            placeMessage?.kind === "ended" ||
            leavesForGood(command, locked) ||
            decision ||
            residents ||
            battles ||
            locked.encounters?.beliefs.length) &&
          locked.live
        ) {
          // Trials share the same immutable document, as with standing acts.
          const { live: _, ...snapshot } = locked;
          locked = snapshot;
        }
        decided = locked.utilityAnswer;
        if (
          changesetId !== undefined &&
          (!locked.physicalBranch || !locked.branchAuthoringAuthorized)
        )
          throw new TrustedCommandIdRefusedError(command.commandId);
        if (
          request.previewStep &&
          (!locked.physicalBranch || locked.clockPolicy?.running !== false)
        )
          throw new BranchRefusedError("branch_clock_running");
        if (unread && locked.declaresGames !== false && !locked.physicalBranch)
          throw new GamesUnreadError();
        const { simulationTime: began, revision } = headOf(locked);
        // A pending visitor decision can resume on a changed scene. Keep the caller's fence.
        if (
          locked.characterAnswers &&
          command.expected.partitionRevision !== undefined &&
          revision !== command.expected.partitionRevision
        )
          return visitorAnswer(journalRequest, locked, {
            ...refused({ code: "stale", reason: "The world changed while a character decided." }),
            visitorDenial: "policy-denied",
          });
        const model =
          (visit || deadline) && ports.journal.recordRefereeAnswer
            ? ports.characterModel
            : undefined;
        const clock = request.trustedWallTime ?? ports.wallTime;
        let sampled: bigint | undefined;
        const wallTime = clock && (() => (sampled ??= clock()));
        const quotes = watchQuotes(locked, behavior?.policy.shops);
        const settled = (step: WorldCommandAppend) => {
          if (placeMessage && step.outcome === "rejected")
            throw new PlaceMessageRefusedError(
              `${placeMessage.kind}: ${JSON.stringify(step.stableResult)}`,
            );
          const settle = (step: WorldCommandAppend, response?: GameResponse) =>
            withHoldings(
              journalRequest,
              locked,
              withGames(
                journalRequest,
                locked,
                step,
                games,
                mayStop,
                perceived,
                began,
                wallTime,
                response,
                criticalHealth,
              ),
              games,
              !!residents || !!quotes,
            );
          const finish = (result: WorldCommandAppend) => {
            const { after: _, ...done } = quotes ? quotes(journalRequest, result) : result;
            return withDoorWitnesses(journalRequest, locked, installed, done);
          };
          const first = settle(step);
          if (
            !residents ||
            !installed ||
            !behavior ||
            !first.after ||
            !first.events.length ||
            first.continuation ||
            locked.physicalBranch
          )
            return finish(first);
          const played = playResidents(
            {
              request: journalRequest,
              locked,
              behavior,
              installed: ports.visitors ?? {
                policy: installed,
                contentHash: behavior.contentHash,
                ...(spaces && { spaceDefinitions: spaces }),
                ...(facts && { facts }),
              },
              perception: perceived,
              wallTime,
            },
            first,
            settle,
            model,
          );
          return finish(played);
        };
        const anchor = locked.visitorAnchor;
        if (visit) {
          if (anchor === undefined || !ports.visitors)
            throw new TypeError("visitor action requires an authorized anchor");
          if (locked.packContentHash !== ports.visitors.contentHash)
            throw new WorldBehaviorMismatchError(
              locked.packContentHash,
              ports.visitors.contentHash,
            );
        }
        const { place } = headOf(locked);
        if (placeMessage?.kind === "undo")
          throw new PlaceMessageRefusedError("undo: it is recorded with the undo itself");
        if (placeMessage?.kind === "clock")
          return settled(followClock(journalRequest, placeMessage, locked));
        if (placeMessage?.kind === "ended")
          return settled(
            endAway(journalRequest, locked, placeMessage.player, placeMessage.by, {
              causationId: decodeOpaqueId(placeMessage.eventId, "CausationId"),
            }),
          );
        // The stay of someone already away ends without a second departure for anyone to see.
        // One who never played has none to end.
        if (command.type === "visitor.leave" && locked.departing === null)
          return locked.away
            ? endAway(journalRequest, locked, locked.away, undefined, {
                announced: place !== undefined,
              })
            : appendControl(journalRequest, locked, command.type, null);
        if (request.clockCommand !== undefined) {
          // How fast a place's own time runs is its owner's to set; the world's clock is the first's.
          if (place && !place.first && request.clockCommand.type !== SET_PLACE_SPEED)
            return WORLD_INPUT_ELSEWHERE;
          if (request.trustedWallTime === undefined)
            throw new TypeError("trusted clock wall time required");
          return settled(
            runClock(journalRequest, request.clockCommand, request.trustedWallTime(), locked),
          );
        }
        if (deadline) {
          const due = appendControl(journalRequest, locked, command.type, null);
          if (!settles || !behavior || !installed) return settled(due);
          return settled(
            withRounds(
              {
                request: journalRequest,
                locked,
                behavior,
                installed: {
                  contentHash: behavior.contentHash,
                  policy: installed,
                  ...(spaces && { spaceDefinitions: spaces }),
                  ...(facts && { facts }),
                },
                perception: perceived,
                wallTime,
              },
              due,
            ),
          );
        }
        if (ruleControl !== undefined) {
          return settled(appendControl(journalRequest, locked, RULE_CONTROL_CHANGED, ruleControl));
        }
        if (readsHoldings) {
          // A read is on record and moves nothing: no game or hand is settled by it. What it tells
          // is for this answer alone, and is never stored.
          told = {
            holdings: holdingsRead(games?.holdings, headOf(locked).privateHoldings),
            sequence: locked.coveredHeadSequence + 1n,
          };
          const { after: _after, ...read } = appendControl(
            journalRequest,
            locked,
            HOLDINGS_READ,
            {},
          );
          return read;
        }
        // The world's own due work lives through what an act took; no client may send a trusted ID.
        if (
          command.type === "world.advance" &&
          locked.clockPolicy?.time === "play" &&
          !isTrustedId(command.commandId)
        )
          return MOVES_WITH_PLAY;
        if (goneThing !== undefined)
          return settled(withdrawGone(journalRequest, locked, goneThing));
        if (behavior === undefined) throw new TypeError("a denied command never runs the kernel");
        const folded: FoldedLearned =
          learning === undefined || beliefs === undefined || locked.learned === undefined
            ? {}
            : foldLearned(locked.learnedActors ?? learning.actorIds, locked.learned, beliefs);
        const over = refusedAfterTheEnd(journalRequest, locked);
        if (over) return visit ? visitorAnswer(journalRequest, locked, over) : over;
        const visitors =
          ports.visitors ??
          (installed && {
            policy: installed,
            contentHash: behavior.contentHash,
            ...(spaces && { spaceDefinitions: spaces }),
            ...(facts && { facts }),
          });
        const equipped =
          visitors && locked.brought?.length
            ? { ...visitors, policy: withBrought(visitors.policy, locked.brought) }
            : visitors;
        const perform = (
          journalRequest: JournalExecuteRequest,
          locked: LockedPartitionState,
          visit: ReturnType<typeof admitVisitorAct> | undefined,
        ) =>
          runKernel(
            journalRequest,
            behavior,
            kernel,
            locked,
            undefined,
            request.runAt,
            visit === undefined || seen || pursuers ? perceived : undefined,
            folded.cognition,
            request.ruleFiringId && {
              id: request.ruleFiringId,
              perceivedEventId: request.perceivedEventId,
              spaces,
              facts,
            },
            ports.branchAuthoringDefinitions,
            request.previewStep !== undefined || request.previewAccounting === true,
            request.previewPrefix,
            request.previewStartRevision,
            request.previewRoots,
            visit && anchor !== undefined && equipped
              ? {
                  admitted: visit,
                  ...(request.unheardOnly && {
                    inspect: (act: VisitorAct) =>
                      checkSpeechAudience(
                        act,
                        request.unheardOnly?.startsWith("watched"),
                        request.unheardOnly?.endsWith("-or-resident"),
                      ),
                  }),
                  visitorHistory: ports.visitorHistory,
                  ...(wallTime && { wallTime }),
                  installed: equipped,
                  ...(ports.accountEvidence && { accountEvidence: ports.accountEvidence }),
                  referee: ports.referee,
                  ...(request.visitorSpaceId && { from: request.visitorSpaceId }),
                  ...(request.visitorInvited && { invited: request.visitorInvited }),
                  ...(request.inLine && { inLine: request.inLine }),
                }
              : undefined,
            placementPolicy && facts ? { ...placementPolicy, facts } : placementPolicy,
            pickFor(locked),
            timedMap && spaces
              ? { ...placementPolicy!, spaceDefinitions: spaces, ...(facts && { facts }) }
              : undefined,
            {
              spaces: leaves || placementPolicy?.residentRounds?.length ? spaces : undefined,
              message: placeMessage,
            },
          );
        if (
          visit &&
          command.type === "visitor.try" &&
          isRecord(command.payload) &&
          command.payload.result === "preview"
        ) {
          const payload = command.payload;
          const { live: _live, ...snapshot } = locked;
          return previewStakes(games?.games, (result, warningActHash) => {
            // Only the detached branch can use this simulated confirmation.
            const action = {
              ...command,
              payload: {
                ...payload,
                result,
                ...(warningActHash && { confirmCommandId: command.commandId }),
              },
            };
            const branch = { ...journalRequest, command: action };
            const admitted = admitVisitorAct({ ...request, command: action }, ports.visitors);
            const step = perform(
              branch,
              warningActHash ? { ...snapshot, warningActHash } : snapshot,
              admitted,
            );
            const settled = withGames(
              branch,
              snapshot,
              step,
              games,
              mayStop,
              undefined,
              began,
              wallTime,
              undefined,
              criticalHealth,
            );
            return { settled, tried: step.tried };
          });
        }
        const answer = () => {
          if (placeMessage?.kind !== "recall") return perform(journalRequest, locked, visit);
          const { request: call, eventId } = placeMessage;
          const state = locked.document.state;
          const depart = placeOfSpace(behavior.policy, call.home)?.placeId !== state.place?.placeId;
          const map =
            equipped &&
            handsMap({
              ...equipped,
              ...(spaces && { spaceDefinitions: spaces }),
              ...(facts && { facts }),
            });
          const choice =
            map &&
            answerRecall(
              withOwners(
                { ...map, ...withAmounts(map, behavior.policy.amounts, state) },
                behavior.policy.ownership,
                locked.sharedWorld === true || visitorsOf(state).shared(),
              ),
              state,
              call,
              depart,
            );
          if (choice && "depart" in choice) {
            const sent = perform(journalRequest, locked, visit);
            if (sent.outcome === "committed") return sent;
          }
          // A later transfer can win before the message arrives. Consume the request once.
          const local = choice && "ok" in choice && choice.ok ? choice : undefined;
          const changed = createWorldState({
            ...(local?.state ?? state),
            revision: state.revision + 1n,
          });
          return appendControl(
            journalRequest,
            locked,
            VISITOR_COMMONS,
            {
              revision: changed.revision.toString(),
              simulationTime: changed.simulationTime.toString(),
              fact: local?.fact ?? { kind: "recall-missed" },
            },
            { changed, causationId: decodeOpaqueId(eventId, "CausationId") },
          );
        };
        const initial = answer();
        const kernelStep =
          decision && equipped && !locked.physicalBranch
            ? decideEncounter(
                {
                  request: journalRequest,
                  locked,
                  behavior,
                  installed: equipped,
                  perception: perceived,
                  wallTime,
                },
                initial,
                model,
                visit?.family.id === "decisions",
              )
            : initial;
        const step = equipped
          ? withPlayer(
              journalRequest,
              locked,
              kernelStep,
              placeMessage,
              { behavior, installed: facts ? { ...equipped, facts } : equipped },
              perceived,
            )
          : kernelStep;
        const standing = equipped
          ? withStanding(
              journalRequest,
              locked,
              step,
              behavior,
              equipped,
              began,
              perceived,
              wallTime,
            )
          : step;
        const result = settled(
          locked.encounters?.beliefs.length && perceived && !locked.physicalBranch
            ? meetResidents(
                {
                  request: journalRequest,
                  locked,
                  behavior,
                  installed: equipped && {
                    ...equipped,
                    ...(meetingSpaces && { spaceDefinitions: meetingSpaces }),
                    ...(meetingFacts && { facts: meetingFacts }),
                  },
                  perception: perceived,
                },
                standing,
                locked.encounterActors ?? [],
              )
            : standing,
        );
        // What followed in the world and its games is in the same public count.
        const counted = result.dispatches?.length
          ? { ...result, dispatches: worldReactionDispatches(journalRequest, result.events) }
          : result;
        const append = visit ? visitorAnswer(journalRequest, locked, counted) : counted;
        if (request.previewStep && append.continuation) {
          return {
            outcome: "rejected",
            events: [],
            stableResult: {
              status: "refused",
              refusal: {
                code: "preview_step_budget",
                path: "payload",
              },
            },
            projectionDelta: null,
          };
        }
        const undone = undoneElsewhere(journalRequest, places, locked, append, installed?.games);
        // The public receipt may omit every event. Cognition must still advance over
        // the entire command, including any private hearings after its visible events.
        let perceptions = append.perceptions;
        if (
          perceptions &&
          (((decision || locked.encounters) && append.privateResponses?.length) ||
            append.events.some(
              (event) => isResidentEvidence(event) || event.type === VISITOR_DECISION,
            ))
        ) {
          const { partitionId, streamId } = journalRequest.route!;
          const from = locked.coveredHeadSequence;
          const own = append.events.filter((event) => event.partitionId === partitionId);
          perceptions = {
            ...perceptions,
            hearingRange: {
              ...worldScope,
              partitionId,
              streamId,
              commandId: command.commandId,
              from,
              to: from + BigInt(own.length),
            },
          };
        }
        return {
          ...append,
          ...(perceptions && { perceptions }),
          ...(undone && { elsewhere: undone }),
          ...(folded.failure !== undefined && { learnedReadFailure: folded.failure }),
        };
      }),
      learning,
      changesetId,
      request.previewStep,
      games,
    );
  const result = await execute()
    .catch(async (error: unknown) => {
      if (error instanceof UtilityPrepared && ports.journal.recordUtilityAnswer) {
        const decisions = await error.resolve();
        await ports.journal.recordUtilityAnswer(journalRequest, encodeUtilityDecisions(decisions));
        return execute();
      }
      if (
        !(error instanceof RefereePrepared) ||
        !ports.referee ||
        !ports.journal.recordRefereeAnswer
      )
        throw error;
      // The committed pending receipt owns the call. Persist the answer before reacquiring
      // partition locks so a settlement conflict can resume without repeating inference.
      let recorded = false;
      const answer = await ports.referee.dispatch(
        { ...error.prepared, partitionId: request.route.partitionId },
        error.anchor,
        {
          commandId: command.commandId,
          commandBytes,
          recorded() {
            recorded = true;
          },
        },
      );
      if (!recorded) await ports.journal.recordRefereeAnswer(journalRequest, answer);
      return execute();
    })
    .catch(async (error: unknown) => {
      // A ruling can hand the turn to a resident. Keep both dispatches on
      // the same receipt, each claimed and answered at most once.
      if (error instanceof CharactersPrepared && ports.journal.recordRefereeAnswer) {
        await ports.journal.recordRefereeAnswer(journalRequest, await error.resolve());
        return execute();
      }
      if (error instanceof GamesUnreadError) return error;
      throw error;
    });
  if (result instanceof GamesUnreadError)
    return runWorldCommand(request, ports, ruleControl, changesetId, goneThing, {
      policy: await ports.behavior.visitorPolicyFor?.(),
    });
  if (decided !== undefined && result.outcome !== "rejected")
    await pick?.recorded?.(decodeUtilityDecisions(decided));
  const value = restoreWorldCommandValue(result.value);
  // Hands are told only with the record of their own reading: this act may have been stepped and
  // then answered by the receipt of an earlier read under its ID.
  const recorded = told !== undefined && result.events[0]?.partitionSequence === told.sequence;
  return {
    commandId: command.commandId,
    outcome: result.outcome === "rejected" ? "rejected" : "committed",
    value:
      told && recorded && value.status === "committed"
        ? { ...value, holdings: told.holdings }
        : value,
    // The journal needs the physical delta for replay. Even the actor learns falls through senses.
    events: result.events.map((event) => {
      if (event.type !== VISITOR_MOBILITY && event.type !== VISITOR_USE) return event;
      const recorded = event.payload as Record<string, unknown>;
      if (!("damage" in recorded)) return event;
      const { damage: _damage, ...payload } = recorded;
      return { ...event, payload, payloadHash: computePayloadHash(payload) };
    }),
  };
}

/** `step`, told of the players who have been in the world's other places, whose consent it may need. */
const inItsWorld =
  (step: WorldCommandStep): WorldCommandStep =>
  (locked) =>
    withSharedWorld(locked.sharedWorld === true, () => step(locked));

type FoldedLearned = Readonly<{ cognition?: LearnedCognition; failure?: LearnedReadFailure }>;

/**
 * Folds what the journal read into the kernel's learned input, as the scenario engine does. A fold
 * that refuses the rows (two revisions of one belief, an entry the kernel would not admit) leaves the
 * command's decisions with no learned cognition, never the command uncommitted.
 */
function foldLearned(
  actorIds: readonly string[],
  learned: StoredLearnedCognition,
  policy: BeliefPolicy,
): FoldedLearned {
  try {
    return {
      cognition: worldLearnedCognition(actorIds, learned.beliefs, learned.episodes, policy),
    };
  } catch (error) {
    if (error instanceof Error) return { failure: "fold-refused" };
    throw error;
  }
}

/** Restores typed clock metadata from the journal's JSON result without losing bigint values. */
export function restoreWorldCommandValue(value: unknown): WorldCommandValue {
  const result = value as WorldCommandValue;
  if (result.status !== "committed" || result.clockPolicy === undefined) return result;
  try {
    return {
      ...result,
      clockPolicy: decodeTimelineClockPolicy(decodeCanonicalNode(result.clockPolicy)),
    };
  } catch (error) {
    if (error instanceof TypeError || error instanceof CanonicalNodeError)
      throw new PartitionStateIntegrityError("malformed-document");
    throw error;
  }
}

/** Only what a player does moves such a world's time: a clock control or an advance is refused. */
const MOVES_WITH_PLAY: WorldCommandAppend = {
  outcome: "rejected",
  events: [],
  projectionDelta: null,
  stableResult: {
    status: "refused",
    refusal: {
      code: "precondition-failed",
      path: "type",
      check: "clock.moves-with-play",
      reason: "Time here moves only with what the player does.",
    },
  },
};

function runClock(
  request: JournalExecuteRequest,
  control: ClockCommand,
  wallTime: bigint,
  locked: LockedPartitionState,
): WorldCommandAppend {
  if (locked.clockPolicy === undefined)
    throw new PartitionStateIntegrityError("malformed-document");
  if (locked.clockPolicy.time === "play") return MOVES_WITH_PLAY;
  const clockPolicy = transitionTimelineClockPolicy(
    locked.clockPolicy,
    control,
    headOf(locked).simulationTime,
    wallTime,
  );
  return appendControl(
    request,
    locked,
    CLOCK_POLICY_CHANGED,
    clockChange(request.command.type, locked.clockPolicy, clockPolicy),
    {
      clockPolicy,
      announced: headOf(locked).place !== undefined && isWorldClockControl(request.command.type),
    },
  );
}

/** Records in this place the end of the stay of a player who is not in it. */
function endAway(
  request: JournalExecuteRequest,
  locked: LockedPartitionState,
  player: VisitorIdentity | EndedPlayer,
  by: string | undefined,
  record: Pick<ControlRecord, "announced" | "causationId">,
): WorldCommandAppend {
  const { principalId, personaId } = player;
  const { authorization, authorityDecision, command } = request;
  const mine = "worldMembershipId" in player;
  // As with a removal in place, the event is the player's and names whoever acted.
  const asked = mine
    ? {
        ...request,
        command: {
          ...command,
          attribution: {
            ...command.attribution,
            initiatorId: authorization.principalId,
            effectiveActorId: personaId,
            principalId,
            personaId,
            worldMembershipId: player.worldMembershipId,
          },
        },
      }
    : request;
  const self = principalId === authorization.principalId;
  const remover = mine && !self ? authorityDecision.inputs.personaId : by;
  const { simulationTime } = headOf(locked);
  return withoutChoices(
    asked,
    appendControl(
      asked,
      locked,
      VISITOR_ENDED,
      {
        principalId,
        personaId,
        forGood: endingOf(locked.document.state, player, remover),
        ...(!mine && { elsewhere: true }),
      },
      record,
    ),
    simulationTime,
    locked.clockPolicy,
    principalId,
  );
}

/**
 * Records the world's clock as another place changed it. This place keeps its own speed, and the
 * first place hands the change on.
 */
function followClock(
  request: JournalExecuteRequest,
  { clockPolicy: world, eventId }: Extract<PlaceMessage, { kind: "clock" }>,
  locked: LockedPartitionState,
): WorldCommandAppend {
  if (locked.clockPolicy === undefined)
    throw new PartitionStateIntegrityError("malformed-document");
  const clockPolicy = followedClockPolicy(locked.clockPolicy, world, headOf(locked).simulationTime);
  return appendControl(
    request,
    locked,
    CLOCK_POLICY_CHANGED,
    clockChange(request.command.type, locked.clockPolicy, clockPolicy),
    {
      clockPolicy,
      causationId: decodeOpaqueId(eventId, "CausationId"),
      announced: headOf(locked).place?.first === true,
    },
  );
}
