import type { CommandId, ObjectId, SimTimeMs } from "@clockgrove/contracts";
import {
  type DecisionTrace,
  entityIsActive,
  type LearnedCognition,
  type NamedRandomState,
  validateLearnedCognition,
  validateWorldBehaviorPack,
  validateWorldState,
  type WorldBehaviorPack,
  type WorldState,
} from "@clockgrove/domain";
import { canonicalSerialize } from "../../canonical.js";
import { serializeNamedRandomState } from "../../random.js";
import { selectUtility } from "./live.js";
import { UTILITY_SCORER, UTILITY_SCORER_VERSION } from "./registry.js";
import { scoreUtility } from "./score.js";

/** Captured at the scoring boundary, never rebuilt from a later world or cognition read. */
export interface CapturedUtilityDecision {
  readonly schemaVersion: 1;
  readonly evaluator: { readonly name: string; readonly version: number };
  /** The complete pinned physical behavior manifest, including its policy and content hash. */
  readonly manifest: WorldBehaviorPack;
  /**
   * The exact integrated view passed to the scorer, before selection or arrival effects,
   * without what players hold unseen, which no scorer reads.
   */
  readonly state: WorldState;
  readonly actorId: ObjectId;
  readonly commandId: CommandId;
  readonly simulationTime: SimTimeMs;
  readonly randomState: NamedRandomState;
  /** Absence means the original decision read no learned cognition. */
  readonly learnedCognition?: LearnedCognition;
  /** The pack kept the actor on its spot, so no walk was open to it. */
  readonly keepsSpot?: true;
  /** Only a validated choice from the original menu, never the raw host response. */
  readonly utilityAnswer?: string;
}

/** One replacement, on the recorded decision's actor only. */
export interface UtilityNeedIntervention {
  readonly kind: "need";
  readonly need: "hunger" | "thirst";
  readonly value: number;
}

/** Scoring evidence only: outcome links belong to later movement and arrival effects. */
export type UtilityScoringTrace = Omit<DecisionTrace, "outcomeLinks">;

export const UTILITY_COUNTERFACTUAL_SCOPE = Object.freeze({
  evaluator: UTILITY_SCORER,
  version: UTILITY_SCORER_VERSION,
  description:
    "One actor need replacement; deterministic candidates, features and selection only. " +
    "No movement, arrival, future simulation, model reasoning or effects. " +
    "Post-selection outcome links are outside baseline verification. Named draws use captured streams.",
});

export type UtilityCounterfactualResult =
  | Readonly<{
      status: "compared";
      scope: typeof UTILITY_COUNTERFACTUAL_SCOPE;
      intervention: UtilityNeedIntervention;
      /** Whether the selected action is unchanged; feature and score changes remain visible. */
      selection: "changed" | "unchanged";
      actual: Readonly<{ label: "actual"; trace: UtilityScoringTrace }>;
      hypothetical: Readonly<{ label: "hypothetical"; trace: UtilityScoringTrace }>;
    }>
  | Readonly<{ status: "baseline_mismatch" }>
  | Readonly<{
      status: "unavailable";
      reason: "missing-input" | "incompatible-input";
    }>
  | Readonly<{
      status: "unsupported";
      reason: "evaluator" | "intervention" | "multiple-interventions";
    }>;

function scoringTrace(trace: DecisionTrace): UtilityScoringTrace {
  const { outcomeLinks: _outcomeLinks, ...scoring } = trace;
  return Object.freeze(scoring);
}

function interventionOf(value: unknown): UtilityNeedIntervention | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const fields = Object.keys(value).sort();
  if (fields.join(",") !== "kind,need,value") return undefined;
  const item = value as Record<string, unknown>;
  if (
    item.kind !== "need" ||
    (item.need !== "hunger" && item.need !== "thirst") ||
    typeof item.value !== "number" ||
    !Number.isInteger(item.value) ||
    item.value < 0 ||
    item.value > 10000
  )
    return undefined;
  return Object.freeze({ kind: "need", need: item.need, value: item.value });
}

/**
 * Reproduce captured scoring evidence exactly before evaluating one validated replacement.
 * Callers own source authorization and capture validation at their storage boundary. This pure
 * function reads only supplied data and returns no effects or evidence writes. Missing or invalid
 * captures fail closed. Even failure results contain no actual or hypothetical scoring evidence.
 */
export function replayUtilityCounterfactual(
  captured: CapturedUtilityDecision | undefined,
  recorded: DecisionTrace | undefined,
  interventions: unknown,
): UtilityCounterfactualResult {
  if (captured === undefined || recorded === undefined)
    return Object.freeze({ status: "unavailable", reason: "missing-input" });
  try {
    // Validate canonical data before reading it: this also rejects accessors and sparse arrays.
    canonicalSerialize(captured);
    canonicalSerialize(recorded);
    if (
      captured.evaluator.name !== UTILITY_SCORER ||
      captured.evaluator.version !== UTILITY_SCORER_VERSION ||
      recorded.selectionTier === "policy"
    )
      return Object.freeze({ status: "unsupported", reason: "evaluator" });
    if (
      captured.schemaVersion !== 1 ||
      captured.manifest.policy.utility?.scorer !== UTILITY_SCORER ||
      captured.manifest.policy.utility.scorerVersion !== UTILITY_SCORER_VERSION
    )
      return Object.freeze({ status: "unavailable", reason: "incompatible-input" });
    if (
      typeof captured.state.simulationTime !== "bigint" ||
      captured.state.simulationTime < 0n ||
      captured.state.simulationTime > (1n << 63n) - 1n
    )
      return Object.freeze({ status: "unavailable", reason: "incompatible-input" });
    validateWorldBehaviorPack(captured.manifest);
    // Scoring-boundary views integrate through the deadline without journaling a new clock.
    // Validate that view at its deadline, retaining the original clock and revision for scoring.
    validateWorldState({ ...captured.state, simulationTime: captured.simulationTime });
    serializeNamedRandomState(captured.randomState);
    if (captured.learnedCognition !== undefined)
      validateLearnedCognition(captured.learnedCognition);
    const actor = captured.state.entities.find((entity) => entity.objectId === captured.actorId);
    if (actor === undefined || !entityIsActive(actor))
      return Object.freeze({ status: "unavailable", reason: "missing-input" });
    if (
      typeof captured.commandId !== "string" ||
      captured.commandId.length === 0 ||
      typeof captured.simulationTime !== "bigint" ||
      captured.simulationTime < captured.state.simulationTime
    )
      return Object.freeze({ status: "unavailable", reason: "incompatible-input" });
    const selection = selectUtility(
      captured.state,
      actor,
      captured.simulationTime,
      captured.manifest.policy,
      captured.commandId,
      captured.learnedCognition,
      captured.randomState,
      captured.utilityAnswer,
      undefined,
      captured.keepsSpot,
    );
    if (captured.utilityAnswer !== undefined && selection.live?.record.status !== "picked")
      return Object.freeze({ status: "baseline_mismatch" });
    const actual = scoringTrace(selection.trace);
    if (canonicalSerialize(actual) !== canonicalSerialize(scoringTrace(recorded)))
      return Object.freeze({ status: "baseline_mismatch" });

    // Validate requests only after baseline verification; no hypothetical can mask a mismatch.
    try {
      canonicalSerialize(interventions);
    } catch {
      return Object.freeze({ status: "unsupported", reason: "intervention" });
    }
    if (Array.isArray(interventions) && interventions.length > 1)
      return Object.freeze({ status: "unsupported", reason: "multiple-interventions" });
    const intervention =
      Array.isArray(interventions) && interventions.length === 1
        ? interventionOf(interventions[0])
        : undefined;
    if (intervention === undefined)
      return Object.freeze({ status: "unsupported", reason: "intervention" });
    const state: WorldState =
      intervention.need === "hunger"
        ? {
            ...captured.state,
            entities: captured.state.entities.map((entity) =>
              entity.objectId === captured.actorId && entity.needs !== undefined
                ? { ...entity, needs: { ...entity.needs, hunger: intervention.value } }
                : entity,
            ),
          }
        : {
            ...captured.state,
            wellbeing: {
              ...captured.state.wellbeing!,
              entries: captured.state.wellbeing!.entries.map((entry) =>
                entry.objectId === captured.actorId
                  ? { ...entry, thirst: intervention.value }
                  : entry,
              ),
            },
          };
    const hypotheticalActor = state.entities.find(
      (entity) => entity.objectId === captured.actorId,
    )!;
    const hypothetical = scoringTrace(
      scoreUtility(
        state,
        hypotheticalActor,
        captured.simulationTime,
        captured.manifest.policy,
        captured.commandId,
        captured.learnedCognition,
        captured.randomState,
        undefined,
        captured.keepsSpot,
      ).trace,
    );
    return Object.freeze({
      status: "compared",
      scope: UTILITY_COUNTERFACTUAL_SCOPE,
      intervention,
      selection:
        canonicalSerialize(actual.selectedAction) ===
        canonicalSerialize(hypothetical.selectedAction)
          ? "unchanged"
          : "changed",
      actual: Object.freeze({ label: "actual", trace: actual }),
      hypothetical: Object.freeze({ label: "hypothetical", trace: hypothetical }),
    });
  } catch {
    return Object.freeze({ status: "unavailable", reason: "incompatible-input" });
  }
}
