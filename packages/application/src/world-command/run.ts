import { decodeOpaqueId, type ObjectId } from "@clockgrove/contracts";
import type { LearnedCognition } from "@clockgrove/domain";
import {
  type BeliefPolicy,
  executeWorldKernel,
  gamesMayStop,
  learningOn,
  perceptionIdOf,
  worldLearnedCognition,
} from "@clockgrove/kernel";
import { CanonicalNodeError, decodeCanonicalNode, encodeCanonicalNode } from "../canonical-node.js";
import { CLOCK_POLICY_CHANGED, RULE_CONTROL_CHANGED } from "../event-registry.js";
import type { JournalExecuteRequest } from "../journal.js";
import { PartitionStateIntegrityError } from "../partition-state.js";
import { encodeUtilityDecisions } from "../replay.js";
import type { RuleControl } from "../rule-controls.js";
import { BranchRefusedError } from "../timeline-branches.js";
import {
  type ClockCommand,
  decodeTimelineClockPolicy,
  transitionTimelineClockPolicy,
} from "../timeline-clock.js";
import { RefereePrepared, withBrought } from "../visitor/families.js";
import { admitVisitorAct, isVisitorCommand } from "../visitor-command.js";
import {
  GamesUnreadError,
  TrustedCommandIdRefusedError,
  UtilityPrepared,
  WorldBehaviorMismatchError,
} from "./errors.js";
import { refusedAfterTheEnd, withGames } from "./games.js";
import { runKernel, WORLD_INPUT_ELSEWHERE } from "./kernel-step.js";
import type { PlaceMessage } from "./place-message.js";
import { appendControl, headOf } from "./record.js";
import type {
  LearnedReadFailure,
  LockedPartitionState,
  StoredLearnedCognition,
  WorldCommandAppend,
  WorldCommandPorts,
  WorldCommandRequest,
  WorldCommandResult,
  WorldCommandValue,
} from "./types.js";
import { withdrawGone } from "./visit.js";

type InstalledPolicy = NonNullable<WorldCommandPorts["visitors"]>["policy"] | undefined;

/** Runs a client or trusted world command. Callers decide which command IDs they may use. */
export async function runWorldCommand(
  request: WorldCommandRequest,
  ports: WorldCommandPorts,
  ruleControl?: RuleControl,
  changesetId?: string,
  /** The brought thing the world itself takes out, its desk item gone. */
  goneThing?: ObjectId,
  /** The installed policy, once a control's step asked for it (`GamesUnreadError`). */
  asked?: Readonly<{ policy: InstalledPolicy }>,
): Promise<WorldCommandResult> {
  const { authorization, command, commandBytes, route, authorityDecision } = request;
  const visit =
    authorityDecision.outcome === "allow" && isVisitorCommand(command.type)
      ? admitVisitorAct(request, ports.visitors)
      : undefined;
  const kernel = ports.kernel ?? executeWorldKernel;
  const behavior =
    authorityDecision.outcome === "allow" &&
    request.clockCommand === undefined &&
    ruleControl === undefined &&
    request.placeMessage?.kind !== "clock" &&
    goneThing === undefined
      ? await ports.behavior.behaviorFor({
          tenantId: command.target.tenantId,
          worldId: command.target.worldId,
          timelineId: command.target.timelineId,
        })
      : undefined;
  const { placeMessage } = request;
  const goes = behavior !== undefined && command.type === "character.go";
  const leaves =
    behavior?.policy?.places !== undefined && (goes || command.type === "place.depart");
  const spaces = goes || leaves ? await ports.behavior.spacesFor?.() : undefined;
  const facts = goes ? await ports.behavior.visitorFactsFor?.() : undefined;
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
  const games = visit || behavior || installed?.games?.length ? installed : undefined;
  // A control of the clock or the rules is an event of the world too, and may start a game or end
  // one. It reads no pack, so its step asks for the games of a world that has any.
  const unread =
    behavior === undefined && installed === undefined && asked === undefined
      ? ports.behavior.visitorPolicyFor
      : undefined;
  const perceives =
    behavior === undefined
      ? games
      : visit === undefined || visit.family.perceived || games?.games?.length;
  const perception = perceives ? await ports.perception?.policyFor(worldScope) : undefined;
  const mayStop = gamesMayStop(games?.games) && (await ports.mayStop?.()) === true;
  const beliefs =
    perception !== undefined ? await ports.perception?.beliefPolicyFor?.(worldScope) : undefined;
  const relationships =
    perception !== undefined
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
  const learners =
    behavior === undefined || beliefs === undefined || (visit && !visit.family.perceived)
      ? []
      : (perception?.actors ?? []).filter((id) => learningOn(beliefs, id));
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
  };
  const fields = command.payload;
  const recipientId = command.attribution.effectiveActorId;
  const lead =
    ["social.lead", "social.follow", "social.refuse"].includes(command.type) &&
    recipientId &&
    fields !== null &&
    typeof fields === "object" &&
    "guideId" in fields &&
    typeof fields.guideId === "string" &&
    fields.guideId.length <= 512 &&
    "invitationId" in fields &&
    typeof fields.invitationId === "string" &&
    fields.invitationId.length <= 512
      ? {
          guideId: fields.guideId,
          invitationId: fields.invitationId,
          recipientId,
          perceptionId: perceptionIdOf(`${fields.invitationId}:event:0`, recipientId),
        }
      : undefined;
  const learning =
    request.clockCommand === undefined && (learners.length > 0 || lead)
      ? {
          actorIds: learners,
          ...(behavior?.policy?.utility?.wants && visit === undefined
            ? { possessions: true as const }
            : {}),
          ...(lead ? { lead } : {}),
        }
      : undefined;
  const pick =
    ports.utilityRun && ports.journal.recordUtilityAnswer && behavior?.policy.utility
      ? ports.utilityRun(behavior.policy.utility)
      : undefined;
  const execute = () =>
    ports.journal.executeWorldCommand(
      journalRequest,
      (locked) => {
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
        const began = headOf(locked).simulationTime;
        const settled = (step: WorldCommandAppend) =>
          withGames(journalRequest, locked, step, games, mayStop, perceived, began);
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
        if (placeMessage?.kind === "clock")
          return settled(followClock(journalRequest, placeMessage, locked));
        if (request.clockCommand !== undefined) {
          if (place && !place.first) return WORLD_INPUT_ELSEWHERE;
          if (request.trustedWallTime === undefined)
            throw new TypeError("trusted clock wall time required");
          return settled(
            runClock(journalRequest, request.clockCommand, request.trustedWallTime(), locked),
          );
        }
        if (ruleControl !== undefined) {
          return settled(appendControl(journalRequest, locked, RULE_CONTROL_CHANGED, ruleControl));
        }
        if (goneThing !== undefined)
          return settled(withdrawGone(journalRequest, locked, goneThing));
        if (behavior === undefined) throw new TypeError("a denied command never runs the kernel");
        const folded: FoldedLearned =
          learning === undefined || beliefs === undefined || locked.learned === undefined
            ? {}
            : foldLearned(learning.actorIds, locked.learned, beliefs);
        const over = refusedAfterTheEnd(journalRequest, locked);
        if (over) return over;
        const step = runKernel(
          journalRequest,
          behavior,
          kernel,
          locked,
          request.runAt,
          visit === undefined || visit.family.perceived ? perceived : undefined,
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
          visit && anchor !== undefined && ports.visitors
            ? {
                admitted: visit,
                installed: locked.brought?.length
                  ? {
                      ...ports.visitors,
                      policy: withBrought(ports.visitors.policy, locked.brought),
                    }
                  : ports.visitors,
                referee: ports.referee,
                ...(request.visitorSpaceId && { from: request.visitorSpaceId }),
                ...(request.visitorInvited && { invited: request.visitorInvited }),
              }
            : undefined,
          placementPolicy,
          pick,
          { spaces: leaves ? spaces : undefined, message: placeMessage },
        );
        const append = settled(step);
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
        return folded.failure === undefined
          ? append
          : { ...append, learnedReadFailure: folded.failure };
      },
      learning,
      changesetId,
      request.previewStep,
      games,
    );
  const result = await execute().catch(async (error: unknown) => {
    if (error instanceof GamesUnreadError) return error;
    if (error instanceof UtilityPrepared && ports.journal.recordUtilityAnswer) {
      const decisions = await error.resolve();
      await ports.journal.recordUtilityAnswer(journalRequest, encodeUtilityDecisions(decisions));
      return execute();
    }
    if (!(error instanceof RefereePrepared) || !ports.referee || !ports.journal.recordRefereeAnswer)
      throw error;
    // The committed pending receipt owns the call. Persist the answer before reacquiring
    // partition locks so a settlement conflict can resume without repeating inference.
    const answer = await ports.referee.dispatch(
      { ...error.prepared, partitionId: request.route.partitionId },
      error.anchor,
    );
    await ports.journal.recordRefereeAnswer(journalRequest, answer);
    return execute();
  });
  if (result instanceof GamesUnreadError)
    return runWorldCommand(request, ports, ruleControl, changesetId, goneThing, {
      policy: await ports.behavior.visitorPolicyFor?.(),
    });
  return {
    commandId: command.commandId,
    outcome: result.outcome === "rejected" ? "rejected" : "committed",
    value: restoreWorldCommandValue(result.value),
    events: result.events,
  };
}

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

function runClock(
  request: JournalExecuteRequest,
  control: ClockCommand,
  wallTime: bigint,
  locked: LockedPartitionState,
): WorldCommandAppend {
  if (locked.clockPolicy === undefined)
    throw new PartitionStateIntegrityError("malformed-document");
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
    {
      reason: request.command.type,
      previousVersion: locked.clockPolicy.version.toString(),
      clockPolicy: encodeCanonicalNode(clockPolicy),
    },
    { clockPolicy, announced: headOf(locked).place?.first === true },
  );
}

/** Records the first place's clock in another: the same policy, unless a later one is here already. */
function followClock(
  request: JournalExecuteRequest,
  { clockPolicy, eventId }: Extract<PlaceMessage, { kind: "clock" }>,
  locked: LockedPartitionState,
): WorldCommandAppend {
  if (locked.clockPolicy === undefined)
    throw new PartitionStateIntegrityError("malformed-document");
  if (locked.clockPolicy.version >= clockPolicy.version)
    return appendControl(request, locked, CLOCK_POLICY_CHANGED, null);
  return appendControl(
    request,
    locked,
    CLOCK_POLICY_CHANGED,
    {
      reason: request.command.type,
      previousVersion: locked.clockPolicy.version.toString(),
      clockPolicy: encodeCanonicalNode(clockPolicy),
    },
    { clockPolicy, causationId: decodeOpaqueId(eventId, "CausationId") },
  );
}
