import type { SimTimeMs } from "@clockgrove/contracts";
import {
  type DecisionTrace,
  entityIsActive,
  type RoutineCandidate,
  shelterReflexThreshold,
  type WorldBehaviorPolicy,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";
import { canonicalSerialize } from "../canonical.js";
import { reliefDemand } from "../systems/utility/demand.js";

export function chooseRoutine(
  state: WorldState,
  actor: WorldEntity,
  time: SimTimeMs,
  policy: WorldBehaviorPolicy,
): DecisionTrace {
  if (actor.actor === undefined) throw new RangeError("routine actor has no needs");
  const rain = BigInt(state.weather.rainIntensity);
  const { food, shelter: cover, rest } = reliefDemand(actor.actor, rain);
  const hunger = food.level;
  const wetness = cover.level;
  const candidates: RoutineCandidate[] = [
    Object.freeze({
      action: Object.freeze({ kind: "stay" as const }),
      features: Object.freeze({ hunger, wetness, rain }),
      score: 0n,
    }),
  ];
  if (rest.weighted > 0n)
    candidates.push(
      Object.freeze({
        action: Object.freeze({ kind: "rest" as const }),
        features: Object.freeze({ taskNeed: rest.level }),
        score: rest.weighted,
      }),
    );
  if (food.present)
    candidates.push(
      Object.freeze({
        action: Object.freeze({ kind: "seek-food" as const }),
        features: Object.freeze({ hunger }),
        score: food.weighted,
      }),
    );
  // A retired shelter is no candidate, as in `scoreUtility`: `impossibleSelections` calls it gone,
  // so selecting it again would bring the decision straight back.
  for (const shelter of state.entities.filter(
    (entity) => cover.present && entity.shelter !== undefined && entityIsActive(entity),
  )) {
    const compatible =
      shelter.spaceId === actor.spaceId &&
      shelter.pose.frameId === actor.pose.frameId &&
      shelter.pose.frameVersion === actor.pose.frameVersion;
    const protection = BigInt(shelter.shelter?.rainProtection ?? 0);
    candidates.push(
      Object.freeze({
        action: Object.freeze({ kind: "seek-shelter" as const, targetObjectId: shelter.objectId }),
        features: Object.freeze({ wetness, rain, protection }),
        score: (cover.weighted * protection) / 10000n,
        ...(!compatible
          ? { excludedReason: "outside-current-space-or-frame" }
          : protection === 0n
            ? { excludedReason: "no-rain-protection" }
            : {}),
      }),
    );
  }
  const eligible = candidates.filter((candidate) => candidate.excludedReason === undefined);
  const reflex =
    wetness >= shelterReflexThreshold(policy.environment)
      ? eligible.filter((candidate) => candidate.action.kind === "seek-shelter")
      : [];
  const pool = reflex.length > 0 ? reflex : eligible;
  const selected = [...pool].sort((left, right) =>
    left.score === right.score
      ? actionKey(left) < actionKey(right)
        ? -1
        : actionKey(left) > actionKey(right)
          ? 1
          : 0
      : left.score > right.score
        ? -1
        : 1,
  )[0];
  if (selected === undefined) throw new RangeError("routine has no eligible invariant-safe action");
  return Object.freeze({
    schemaVersion: 1,
    objectId: actor.objectId,
    inputRevision: state.revision,
    simulationTime: time,
    policyVersion: policy.version,
    selectionTier: reflex.length > 0 ? "reflex" : "utility",
    candidates: Object.freeze(candidates),
    selectedAction: selected.action,
    perceptionRefs: Object.freeze([]),
    beliefRefs: Object.freeze([]),
    memoryRefs: Object.freeze([]),
    randomDraws: Object.freeze([]),
    outcomeLinks: Object.freeze([]),
  });
}
/** Whether a selection repeats the actor's current action (same kind and target). */
export function sameAction(
  selected: { readonly kind: string; readonly targetObjectId?: string },
  prior: { readonly kind: string; readonly targetObjectId?: string } | undefined,
): boolean {
  return prior !== undefined && canonicalSerialize(selected) === canonicalSerialize(prior);
}
function actionKey(candidate: RoutineCandidate): string {
  return `${candidate.action.kind}:${candidate.action.targetObjectId ?? ""}`;
}
