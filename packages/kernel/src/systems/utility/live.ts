import {
  type CommandId,
  decodeCanonicalNode,
  encodeCanonicalNode,
  type SimTimeMs,
} from "@clockgrove/contracts";
import type {
  DecisionTrace,
  LearnedCognition,
  NamedRandomState,
  WorldBehaviorPolicy,
  WorldEntity,
  WorldState,
} from "@clockgrove/domain";
import {
  type LiveDecisionRecord,
  replayLiveDecision,
  resolveLiveDecision,
} from "../../live-decision.js";
import type { WorldKernelInput } from "../../world/input.js";
import { type PlanningRequest, planningRequestFor } from "./ambiguity.js";
import type { ShopView } from "./buying.js";
import { actionKey, routineJitter, scoreUtility, type UtilityScoring } from "./score.js";

/** A host answer for a new dispatch or the complete recorded menu and resolution for replay. */
export type UtilityAnswer = string | null | undefined | LiveDecisionRecord;

/** Read only the slot being planned. The empty key cannot match an action key. */
export function utilityAnswerAt(
  input: { readonly utilityAnswers?: readonly UtilityAnswer[] },
  index: number,
): UtilityAnswer {
  const field = Object.getOwnPropertyDescriptor(input, "utilityAnswers");
  if (!field) return undefined;
  if (!("value" in field)) return "";
  const answers: unknown = field.value;
  if (answers === undefined) return undefined;
  if (!Array.isArray(answers) || Object.getPrototypeOf(answers) !== Array.prototype) return "";
  const slot = Object.getOwnPropertyDescriptor(answers, index);
  if (!slot) return index < answers.length ? "" : undefined;
  if (!slot.enumerable || !("value" in slot)) return "";
  const value: unknown = slot.value;
  if (value === null || value === undefined || typeof value === "string") return value;
  if (typeof value !== "object") return "";
  // Snapshot plain journal data before replay validates the menu and resolution.
  return decodeCanonicalNode(encodeCanonicalNode(value)) as LiveDecisionRecord;
}

/** The original scored subject and the engine's resolution, in trial order. */
export interface UtilityDecisionResolution {
  readonly commandId: CommandId;
  readonly archetype: string;
  readonly trace: DecisionTrace;
  readonly record: LiveDecisionRecord;
  /** The event limit stopped this call before dispatch. */
  readonly deferred?: true;
}

export interface RoutineSelection extends UtilityScoring {
  readonly request?: PlanningRequest;
  readonly live?: UtilityDecisionResolution;
}

/** Resolve before planning, retaining the fixed scorer's request even when the action changes. */
export function selectUtility(
  state: WorldState,
  actor: WorldEntity,
  time: SimTimeMs,
  policy: WorldBehaviorPolicy,
  commandId: CommandId,
  learned: LearnedCognition | undefined,
  randomState: NamedRandomState,
  answer: UtilityAnswer,
  explore?: WorldKernelInput["exploreOutcome"],
  keepsSpot = false,
  shopView?: ShopView,
): RoutineSelection {
  const scored = scoreUtility(
    state,
    actor,
    time,
    policy,
    commandId,
    learned,
    randomState,
    explore,
    keepsSpot,
    shopView,
  );
  const utility = policy.utility;
  // Work follows the resident's own rules, so no model is asked about it.
  if (!utility?.ambiguity || scored.work !== undefined) return scored;
  const request = planningRequestFor(scored.trace, utility.ambiguity, commandId);
  if (!request) return scored;
  const fixed = { ...scored, request };
  const point = utility.decisionPoints?.points.find(
    ({ scope, trigger }) =>
      (!scope ||
        scope.actorIds?.includes(actor.objectId) ||
        scope.archetypes?.includes(actor.archetypeId)) &&
      (trigger.kind === "declared-ambiguity" ||
        (request.condition.kind === "score-margin" &&
          request.condition.margin <= trigger.maxMargin)),
  );
  if (!point || request.candidates.length < 2) return fixed;
  const candidates = new Map(
    request.candidates.map((candidate) => [actionKey(candidate), candidate]),
  );
  if (candidates.size !== request.candidates.length) return fixed;
  const menu = {
    actorId: actor.objectId,
    pointId: point.id,
    options: Array.from(candidates.keys(), (key) => ({ key, description: key })),
    fallback: actionKey({ action: request.fallbackAction }),
  };
  if (explore && answer === undefined) {
    const alternatives = menu.options.filter((option) => option.key !== menu.fallback);
    const index = explore(
      "utility",
      alternatives.length + 1,
      0,
      JSON.stringify([actor.objectId, String(time), point.id]),
    );
    answer = alternatives[index - 1]?.key;
  }
  const record =
    typeof answer === "object" && answer !== null
      ? replayLiveDecision(menu, answer)
      : resolveLiveDecision(menu, answer);
  const live = { commandId, archetype: actor.archetypeId, trace: scored.trace, record };
  if (record.choice === record.fallback) return { ...fixed, live };

  const { action } = candidates.get(record.choice)!;
  const repertoire = utility.repertoire;
  const duration = repertoire?.routines.find((routine) => routine.kind === action.kind)?.durationMs;
  const jitter = repertoire
    ? routineJitter(scored.trace.randomDraws[1]!.rawValue, repertoire.timingJitterMs)
    : 0n;
  return {
    ...fixed,
    live,
    trace: Object.freeze({ ...scored.trace, selectedAction: action }),
    target:
      action.targetObjectId === undefined
        ? undefined
        : state.entities.find((entity) => entity.objectId === action.targetObjectId),
    nextDecisionDelay: (duration ?? policy.decisionIntervalMs) + jitter,
  };
}
