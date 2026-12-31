import type { ObjectId, SimTimeMs } from "@clockgrove/contracts";
import {
  type DecisionTrace,
  deriveComfort,
  distanceFloor,
  entityIsActive,
  findLifecycleLife,
  foodFreshnessBasisPoints,
  type GroupSafety,
  hasBuyingWork,
  isBeliefAct,
  type LearnedCognition,
  lifecycleForKind,
  MAX_SCRIPTED_ENTRIES,
  type MovementDestination,
  type MovementRecord,
  meetsActivityCondition,
  movementCompletionTime,
  type NamedRandomState,
  orderCarriedBy,
  pendingTaskOf,
  positionAt,
  type RoutineCandidate,
  sameCoordinates,
  shelterMatches,
  shelterReflexThreshold,
  timeOfDayAt,
  type WorldBehaviorPolicy,
  type WorldEntity,
  type WorldState,
  workResident,
} from "@clockgrove/domain";
import { resourceSenses } from "../../perception/resolver.js";
import { drawNamedRandomStream } from "../../random.js";
import { planMovement } from "../../spatial/movement.js";
import type { WorldKernelInput } from "../../world/input.js";
import { harmsAnother, withheldFromCharacter } from "../../world/ownership.js";
import { beliefActCandidates } from "./belief-acts.js";
import type { ShopView } from "./buying.js";
import { reliefDemand } from "./demand.js";
import { utilityPolicyVersion } from "./registry.js";
import { workSites } from "./sites.js";
import { type WorkOption, workOptions, workRest } from "./work.js";

/**
 * Whether an actor at `position` has already reached a seek's target: at its coordinates, or, for
 * a shelter, anywhere within the cover it declares (`shelterMatches`) unless its exact anchor is
 * required. Such a target costs no travel and is arrived at in place.
 */
export function reachedInPlace(
  actor: WorldEntity,
  kind: string,
  target: WorldEntity,
  position: readonly bigint[],
  requireShelterAnchor = false,
): boolean {
  return (
    sameCoordinates(position, target.pose.coordinates) ||
    (!requireShelterAnchor &&
      (kind === "seek-shelter" || target.shelter !== undefined) &&
      shelterMatches(actor, target, position))
  );
}

/** Where the actor is at `time`: along its active movement, else its pose. */
export function actorPosition(actor: WorldEntity, time: SimTimeMs): readonly bigint[] {
  const movement = actor.movement;
  return movement?.status === "active"
    ? positionAt(movement.segment, time)
    : actor.pose.coordinates;
}

/** The movement destination of a target: the actor-frame anchor at its coordinates, else its pose. */
export function destinationFor(
  state: WorldState,
  actor: WorldEntity,
  target: WorldEntity,
): MovementDestination {
  for (const graph of state.anchorGraphs ?? []) {
    if (graph.frameId !== actor.pose.frameId || graph.frameVersion !== actor.pose.frameVersion)
      continue;
    const anchor = graph.anchors.find((candidate) =>
      sameCoordinates(candidate.coordinates, target.pose.coordinates),
    );
    if (anchor !== undefined)
      return Object.freeze({
        kind: "anchor",
        anchorId: anchor.anchorId,
        graphVersion: graph.version,
      });
  }
  return Object.freeze({
    kind: "pose",
    pose: Object.freeze({
      frameId: target.pose.frameId,
      frameVersion: target.pose.frameVersion,
      coordinates: target.pose.coordinates,
    }),
  });
}

/** The timing stream is drawn once, including when a live pick changes the duration. */
export function routineJitter(rawValue: bigint, maximum: bigint): bigint {
  return (rawValue + 2147483648n) % (maximum + 1n);
}

function sameAction(
  left: RoutineCandidate["action"] | undefined,
  right: RoutineCandidate["action"],
): boolean {
  return left?.kind === right.kind && left.targetObjectId === right.targetObjectId;
}

export function actionKey(candidate: Pick<RoutineCandidate, "action">): string {
  const { kind, targetObjectId = "", thingId } = candidate.action;
  return `${kind}:${targetObjectId}${thingId === undefined ? "" : `:${thingId}`}`;
}

/** Selection order of `clockgrove.routine-utility@1`: higher score first, then the action key. */
export function compareCandidates(left: RoutineCandidate, right: RoutineCandidate): number {
  if (left.score !== right.score) return left.score > right.score ? -1 : 1;
  const leftKey = actionKey(left);
  const rightKey = actionKey(right);
  return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
}

/** The exact plan a seek starts from `start` at `time`, or undefined when none can be planned. */
export function planFor(
  state: WorldState,
  actor: WorldEntity,
  target: WorldEntity,
  start: readonly bigint[],
  unitsPerSecond: bigint,
  time: SimTimeMs,
  commandId: string,
  lineage: {
    readonly priorMovementId?: string;
    readonly initialInside: readonly string[];
    readonly exitedAtStart: readonly string[];
  },
): MovementRecord | undefined {
  const plan = planMovement(
    state,
    actor,
    start,
    destinationFor(state, actor, target),
    unitsPerSecond,
    time,
    commandId,
    lineage,
  );
  return plan.ok ? plan.record : undefined;
}

export interface UtilityScoring {
  readonly trace: DecisionTrace;
  readonly randomState?: NamedRandomState;
  readonly nextDecisionDelay?: bigint;
  /** The selected candidate's target entity, absent for `stay`. */
  readonly target: WorldEntity | undefined;
  /** The selected work, when the actor's choice is work. */
  readonly work?: WorkOption;
  readonly workSites?: WorldEntity["workSites"];
}

/**
 * Whether attributed evidence may take effect: the attributing actor had not died before
 * `effectiveAt`. Unattributed evidence, and a world without lifecycle state, always holds.
 */
function attributionHolds(
  state: WorldState,
  attributedTo: ObjectId | undefined,
  effectiveAt: SimTimeMs,
): boolean {
  if (attributedTo === undefined) return true;
  const death = findLifecycleLife(state.lifecycle, attributedTo)?.death;
  return death === null || death === undefined || effectiveAt <= death.diedAt;
}

interface CognitionEntry {
  readonly ref: string;
  readonly kind: "belief" | "memory";
  readonly targetObjectId: ObjectId;
  readonly value: number;
  readonly effectiveAt: SimTimeMs;
}

/**
 * One decision's scripted plus learned entries, at most `MAX_SCRIPTED_ENTRIES`: above the bound
 * the highest values are kept, ties by ref. Order is irrelevant to the trace, which sorts refs.
 */
function boundCognition(entries: readonly CognitionEntry[]): readonly CognitionEntry[] {
  if (entries.length <= MAX_SCRIPTED_ENTRIES) return entries;
  return [...entries]
    .sort((left, right) =>
      left.value !== right.value
        ? right.value - left.value
        : left.ref < right.ref
          ? -1
          : left.ref > right.ref
            ? 1
            : 0,
    )
    .slice(0, MAX_SCRIPTED_ENTRIES);
}

/** The actor's effective, bounded scripted plus learned entries at `time`, as a decision reads them. */
export function effectiveCognition(
  state: WorldState,
  actor: WorldEntity,
  time: SimTimeMs,
  learned: LearnedCognition | undefined,
): readonly CognitionEntry[] {
  const scripted = (state.scriptedCognition?.entries ?? []).filter(
    (item) =>
      item.actorId === actor.objectId &&
      item.effectiveAt <= time &&
      attributionHolds(state, item.attributedTo, item.effectiveAt),
  );
  const known = [
    ...scripted,
    ...(learned?.entries ?? []).filter(
      (item) => item.actorId === actor.objectId && item.effectiveAt <= time,
    ),
  ];
  // What someone knows of another place of their world is no choice here.
  const here = new Set(state.place && state.entities.map(({ objectId }) => objectId));
  return boundCognition(
    state.place === undefined ? known : known.filter((item) => here.has(item.targetObjectId)),
  );
}

function sameFrameAs(
  target: WorldEntity,
  actor: WorldEntity,
  position: readonly bigint[],
): boolean {
  return (
    target.spaceId === actor.spaceId &&
    target.pose.frameId === actor.pose.frameId &&
    target.pose.frameVersion === actor.pose.frameVersion &&
    target.pose.coordinates.length === position.length
  );
}

/**
 * Whether a walking actor can be under a shelter's declared cover mid-walk: the shelter declares
 * `coverRadius`, is active, is not itself moving, and stands in the walk's space and frame, and
 * the walk takes no portal.
 */
export function coversWalk(
  actor: WorldEntity,
  shelter: WorldEntity,
  movement: MovementRecord,
): boolean {
  return (
    shelter.shelter?.coverRadius !== undefined &&
    shelter.objectId !== actor.objectId &&
    (shelter.lifecycle === undefined || shelter.lifecycle.status === "active") &&
    shelter.movement?.status !== "active" &&
    shelter.spaceId === actor.spaceId &&
    shelter.pose.frameId === movement.frameId &&
    shelter.pose.frameVersion === movement.frameVersion &&
    movement.portalSteps === undefined
  );
}
/** The rain protection of the shelter an object is in: none once that shelter is retired. */
export function rainProtectionOf(
  state: WorldState,
  actor: WorldEntity,
  locations?: ReadonlyMap<string, WorldEntity>,
): number {
  const location =
    actor.locationId === undefined
      ? undefined
      : locations
        ? locations.get(actor.locationId)
        : state.entities.find((entity) => entity.objectId === actor.locationId);
  // A walker's pose is where its walk began; under a declared cover the walk keeps its location
  // to the cover's boundary (`coverChanges`), so that location is what covers it.
  const walk = actor.movement?.status === "active" ? actor.movement : undefined;
  const sheltered =
    location !== undefined &&
    (walk !== undefined && coversWalk(actor, location, walk)
      ? true
      : shelterMatches(actor, location))
      ? (location.shelter?.rainProtection ?? 0)
      : 0;
  return Math.max(actor.weatherProtection?.rainProtection ?? 0, sheltered);
}
export function isProtectiveFamilyRefuge(
  policy: WorldBehaviorPolicy,
  actor: WorldEntity,
  target: WorldEntity,
  position: readonly bigint[],
): boolean {
  return (
    policy.utility?.familySafety?.some(
      (group) =>
        target.objectId === group.refugeObjectId &&
        (!group.members || group.members.includes(actor.objectId)) &&
        (group.rainIntensityAtLeast === undefined || (target.shelter?.rainProtection ?? 0) > 0),
    ) === true &&
    entityIsActive(target) &&
    target.movement?.status !== "active" &&
    sameFrameAs(target, actor, position)
  );
}

function familySafetyTriggered(
  safety: GroupSafety,
  refuge: WorldEntity,
  state: WorldState,
  policy: WorldBehaviorPolicy,
  actor: WorldEntity,
  time: SimTimeMs,
): boolean {
  if (safety.members && !safety.members.includes(actor.objectId)) return false;
  const condition =
    safety.when !== undefined && meetsActivityCondition(state, actor, refuge, safety.when);
  if (!safety.dependentStages) return condition;
  if (policy.lifecycle === undefined || state.lifecycle === undefined) return false;
  const entities = new Map(state.entities.map((entity) => [entity.objectId, entity]));
  for (const life of state.lifecycle.entries) {
    const child = entities.get(life.objectId);
    if (life.death !== null || child === undefined || !entityIsActive(child)) continue;
    const kind = lifecycleForKind(policy.lifecycle, child.archetypeId);
    const stage = kind?.stages[life.stageIndex];
    if (stage === undefined || !safety.dependentStages.includes(stage.name)) continue;
    const childPosition = actorPosition(child, time);
    const parents = life.parentIds.flatMap((id) => {
      const parent = entities.get(id);
      const parentLife = findLifecycleLife(state.lifecycle, id);
      return parent !== undefined &&
        entityIsActive(parent) &&
        parentLife?.death === null &&
        sameFrameAs(parent, child, childPosition)
        ? [parent]
        : [];
    });
    if (child.objectId !== actor.objectId && !parents.some((p) => p.objectId === actor.objectId))
      continue;
    if (condition) return true;
    const maxDistance = safety.maxParentDistance;
    const separated =
      maxDistance !== undefined &&
      parents.some((parent) => {
        const parentPosition = actorPosition(parent, time);
        const squared = childPosition.reduce((sum, coordinate, index) => {
          const delta = coordinate - parentPosition[index]!;
          return sum + delta * delta;
        }, 0n);
        return squared > maxDistance * maxDistance;
      });
    const exposed =
      safety.rainIntensityAtLeast !== undefined &&
      state.weather.rainIntensity >= safety.rainIntensityAtLeast &&
      rainProtectionOf(state, child) === 0;
    if (separated || exposed) return true;
  }
  return false;
}

/** The actor's contradicted beliefs about the target effective at `time`. */
function contradictedFor(
  learned: LearnedCognition | undefined,
  actor: WorldEntity,
  target: WorldEntity,
  time: SimTimeMs,
): readonly CognitionEntry[] {
  return (learned?.contradicted ?? []).filter(
    (item) =>
      item.actorId === actor.objectId &&
      item.targetObjectId === target.objectId &&
      item.effectiveAt <= time,
  );
}

function targetPerception(
  state: WorldState,
  actor: WorldEntity,
  position: readonly bigint[],
  range: bigint,
  declaration: WorldBehaviorPolicy["resourcePerception"],
): (target: WorldEntity) => boolean {
  let senses: ReturnType<typeof resourceSenses> | undefined;
  return (target) => {
    if (!sameFrameAs(target, actor, position)) return false;
    if (distanceFloor(position, target.pose.coordinates) <= range) return true;
    if (!declaration || !(isActiveFood(target) || isActiveWater(target))) return false;
    senses ??= resourceSenses(state, actor, position, declaration);
    return senses(target);
  };
}

type UnseenJudgement = "believed" | "disbelieved" | undefined;

function judgeUnseen(
  effective: readonly CognitionEntry[],
  contradicted: readonly CognitionEntry[],
): UnseenJudgement {
  if (effective.some((item) => item.kind === "belief")) return "believed";
  return contradicted.length > 0 ? "disbelieved" : undefined;
}

/**
 * How the actor judges a food holder it cannot see, when the world's belief policy learns
 * (`learned.assumedFreshness` present): `believed` when an effective belief about it holds,
 * `disbelieved` when only a contradicted belief does, else undefined. Undefined too when judgement
 * is off, the target is not food, is outside the actor's space or frame, or is perceived.
 */
export function unseenFoodJudgement(
  state: WorldState,
  actor: WorldEntity,
  target: WorldEntity,
  time: SimTimeMs,
  policy: WorldBehaviorPolicy,
  learned: LearnedCognition | undefined,
): UnseenJudgement {
  const utility = policy.utility;
  if (learned?.assumedFreshness === undefined || utility === undefined) return undefined;
  if (target.resource?.kind !== "food") return undefined;
  const position = actorPosition(actor, time);
  if (!sameFrameAs(target, actor, position)) return undefined;
  if (
    targetPerception(
      state,
      actor,
      position,
      utility.perceptionRange,
      policy.resourcePerception,
    )(target)
  )
    return undefined;
  const effective = effectiveCognition(state, actor, time, learned).filter(
    (item) => item.targetObjectId === target.objectId,
  );
  return judgeUnseen(effective, contradictedFor(learned, actor, target, time));
}

const EMPTY_LINEAGE = Object.freeze({ initialInside: [], exitedAtStart: [] });

function isActiveFood(entity: WorldEntity): boolean {
  return entityIsActive(entity) && entity.resource?.kind === "food";
}
function isActiveWater(entity: WorldEntity): boolean {
  return entityIsActive(entity) && entity.resource?.kind === "water";
}

/**
 * `clockgrove.routine-utility@1`: scores `stay` and one seek per active food holder, water holder
 * and shelter in object id order, then selects like `chooseRoutine` (reflex, best score, action
 * key). Repertoire choices consume only their declared named streams.
 */
export function scoreUtility(
  state: WorldState,
  actor: WorldEntity,
  time: SimTimeMs,
  policy: WorldBehaviorPolicy,
  commandId: string,
  learned?: LearnedCognition,
  randomState?: NamedRandomState,
  explore?: WorldKernelInput["exploreOutcome"],
  /** Whether the actor never steps from its spot: whatever it would have to walk to is unreachable. */
  keepsSpot = false,
  shopView?: ShopView,
): UtilityScoring {
  return scoreTicket(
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
}

// An alternative ticket must pass through the same target and movement planning.
// At most one rescore is needed, since it receives the selected ticket.
function scoreTicket(
  state: WorldState,
  actor: WorldEntity,
  time: SimTimeMs,
  policy: WorldBehaviorPolicy,
  commandId: string,
  learned: LearnedCognition | undefined,
  randomState: NamedRandomState | undefined,
  explore: WorldKernelInput["exploreOutcome"],
  keepsSpot: boolean,
  shopView: ShopView | undefined,
  ticketOverride?: bigint,
): UtilityScoring {
  const utility = policy.utility;
  const wellbeing = policy.wellbeing;
  const environment = policy.environment;
  if (utility === undefined || wellbeing === undefined)
    throw new RangeError("utility scoring needs utility and wellbeing policies");
  const needs = actor.actor;
  const entry = state.wellbeing?.entries.find((candidate) => candidate.objectId === actor.objectId);
  if (needs === undefined || entry === undefined)
    throw new RangeError("utility actor has no needs or wellbeing");
  const rain = BigInt(state.weather.rainIntensity);
  const { food, water, shelter, rest } = reliefDemand(needs, rain);
  const hunger = food.level;
  const thirst = water.level;
  const wetness = shelter.level;
  const health = BigInt(entry.health);
  const comfort = deriveComfort(needs).comfort;
  const uncomfortable = comfort === "uncomfortable" ? 10000n : 0n;
  const urgency = comfort === "comfortable" ? 10000n : 20000n - health;
  const base = { hunger, thirst, wetness, rain, health, uncomfortable, U: urgency };
  const position = actorPosition(actor, time);
  const interval = policy.decisionIntervalMs;
  const cognition = effectiveCognition(state, actor, time, learned);
  const assumedFreshness = learned?.assumedFreshness;
  const used = new Map<string, "belief" | "memory">();
  const perceptionRefs = new Map<ObjectId, string>();
  const plans = new Map<ObjectId, MovementRecord | undefined>();
  const movementPlan = (target: WorldEntity): MovementRecord | undefined => {
    if (keepsSpot) return undefined;
    if (!plans.has(target.objectId))
      plans.set(
        target.objectId,
        planFor(
          state,
          actor,
          target,
          position,
          utility.unitsPerSecond,
          time,
          commandId,
          EMPTY_LINEAGE,
        ),
      );
    return plans.get(target.objectId);
  };
  const perceivedTarget = targetPerception(
    state,
    actor,
    position,
    utility.perceptionRange,
    policy.resourcePerception,
  );
  const targetEvidence = (target: WorldEntity) =>
    cognition.filter((item) => item.targetObjectId === target.objectId);

  const candidates: RoutineCandidate[] = [
    Object.freeze({
      action: Object.freeze({ kind: "stay" as const }),
      features: Object.freeze({ ...base }),
      score: 0n,
    }),
  ];
  const restNeeded =
    rest.weighted > 0n &&
    (comfort !== "comfortable" ||
      !utility.repertoire?.routines.some((routine) => routine.kind === "rest"));
  if (restNeeded)
    candidates.push(
      Object.freeze({
        action: Object.freeze({ kind: "rest" as const }),
        features: Object.freeze({ ...base, taskNeed: rest.level }),
        score: (rest.weighted * urgency) / 10000n,
      }),
    );
  const resident = workResident(policy, actor.objectId);
  const work = resident && utility.work;
  const sites =
    resident && shopView?.map
      ? workSites(
          state,
          actor,
          policy,
          resident,
          time,
          perceivedTarget,
          cognition,
          shopView.map,
          learned?.whereabouts,
        )
      : undefined;
  const buys = resident && hasBuyingWork(policy, resident);
  const dry = wetness < shelterReflexThreshold(environment);
  // A comfortable resident has no need to seek; an uncomfortable one looks only at what it knows.
  const known = (entity: WorldEntity): boolean =>
    work === undefined ||
    ((comfort !== "comfortable" || !dry) &&
      (perceivedTarget(entity) || targetEvidence(entity).length > 0));
  const targets = state.entities.filter(
    (entity) =>
      entity.objectId !== actor.objectId &&
      (isActiveFood(entity)
        ? food.present
        : isActiveWater(entity)
          ? water.present
          : shelter.present && entityIsActive(entity) && entity.shelter !== undefined) &&
      known(entity) &&
      // A shopper cannot take a listed meal for free, even in a solo world.
      !(
        buys &&
        (policy.shops?.listings.some(
          (listing) => listing.stockId === entity.objectId && listing.actorId !== actor.objectId,
        ) ||
          state.stalls?.some((stall) => stall.stockId === entity.objectId))
      ),
  );
  const byTarget = new Map<string, WorldEntity>();
  for (const target of targets) {
    const kind = isActiveFood(target)
      ? ("seek-food" as const)
      : isActiveWater(target)
        ? ("seek-water" as const)
        : ("seek-shelter" as const);
    byTarget.set(`${kind}:${target.objectId}`, target);
    const sameFrame = sameFrameAs(target, actor, position);
    const effective = targetEvidence(target);
    let expectation = 0n;
    for (const item of effective) expectation += BigInt(item.value);
    if (expectation > 10000n) expectation = 10000n;
    const perceived = perceivedTarget(target);
    const remembered = effective.some((item) => item.kind === "memory");
    let travelMs = 0n;
    let planned = true;
    // A shelter whose declared cover already covers the actor is reached where it stands.
    if (sameFrame && !reachedInPlace(actor, kind, target, position)) {
      const record = movementPlan(target);
      if (record === undefined) planned = false;
      else travelMs = movementCompletionTime(record.segment) - time;
    }
    const features: Record<string, bigint> = {
      ...base,
      travelMs,
      perceived: perceived ? 10000n : 0n,
      remembered: remembered ? 10000n : 0n,
      expectation,
    };
    if (actor.personality !== undefined) {
      features.personalityPreference = actor.personality.preferences.includes(target.objectId)
        ? 10000n
        : 0n;
      features.personalityAversion = actor.personality.aversions.includes(target.objectId)
        ? 10000n
        : 0n;
    }
    let need: bigint;
    let excluded: string | undefined;
    // An unseen food holder is judged by what the actor believes, never by its true state.
    const unseenFood =
      kind === "seek-food" && assumedFreshness !== undefined && sameFrame && !perceived;
    const contradicted = unseenFood ? contradictedFor(learned, actor, target, time) : [];
    const judgement = unseenFood ? judgeUnseen(effective, contradicted) : undefined;
    if (judgement !== undefined && assumedFreshness !== undefined) {
      features.freshness = BigInt(assumedFreshness);
      need = (food.weighted * features.freshness) / 10000n;
    } else if (kind === "seek-food") {
      const perishable = policy.ecology?.perishables.find(
        (holder) => holder.objectId === target.objectId,
      );
      const arrived = state.ecology?.perishables.find(
        (holder) => holder.objectId === target.objectId,
      );
      const quantity = target.resource?.quantity ?? 0;
      const freshness =
        perishable === undefined
          ? 10000n
          : BigInt(
              foodFreshnessBasisPoints(
                {
                  shelfLifeMs: perishable.shelfLifeMs,
                  arrivedAt: arrived?.arrivedAt ?? null,
                  quantity,
                },
                time,
              ) ?? 0,
            );
      features.freshness = freshness;
      need = (food.weighted * freshness) / 10000n;
    } else if (kind === "seek-water") {
      need = water.weighted;
    } else {
      const protection = BigInt(target.shelter?.rainProtection ?? 0);
      features.protection = protection;
      need = (shelter.weighted * protection) / 10000n;
    }
    let expectationTerm = expectation * BigInt(utility.expectationWeight);
    if (utility.scaleExpectationByNeed) {
      const demand =
        kind === "seek-food" ? hunger : kind === "seek-water" ? thirst : shelter.demand;
      if (demand < 10000n) expectationTerm = (expectationTerm * demand) / 10000n;
    }
    const score =
      (need * urgency) / 10000n +
      expectationTerm +
      (features.personalityPreference ?? 0n) -
      (features.personalityAversion ?? 0n) -
      (travelMs * BigInt(utility.travelWeight) * 10000n) / interval;
    if (!sameFrame) excluded = "outside-current-space-or-frame";
    // It leaves another's food and water alone; whoever owns a roof may still stand under it.
    else if (
      kind !== "seek-shelter" &&
      withheldFromCharacter(state, policy, target.objectId, actor.objectId)
    )
      excluded = "anothers";
    else if (!perceived && effective.length === 0) excluded = "not-perceived";
    else if (judgement === "disbelieved") excluded = "believed-unavailable";
    else if (
      judgement !== "believed" &&
      kind !== "seek-shelter" &&
      (target.resource?.quantity ?? 0) <= 0
    )
      excluded = "unavailable";
    else if (kind === "seek-shelter" && features.protection === 0n) excluded = "no-rain-protection";
    else if (!planned) excluded = "unreachable";
    if (excluded === undefined) {
      if (perceived) perceptionRefs.set(target.objectId, `perceived:${target.objectId}@${time}`);
      for (const item of effective) used.set(item.ref, item.kind);
    } else if (perceived) {
      perceptionRefs.set(target.objectId, `perceived:${target.objectId}@${time}`);
    }
    // The contradicted belief behind a `believed-unavailable` exclusion is a belief the decision read.
    if (excluded === "believed-unavailable")
      for (const item of contradicted) used.set(item.ref, "belief");
    candidates.push(
      Object.freeze({
        action: Object.freeze({ kind, targetObjectId: target.objectId as ObjectId }),
        features: Object.freeze(features),
        score,
        ...(excluded === undefined ? {} : { excludedReason: excluded }),
      }),
    );
  }
  for (const { candidate, ref, target } of beliefActCandidates({
    state,
    actor,
    time,
    utility,
    decisionIntervalMs: interval,
    whereabouts: learned?.whereabouts ?? [],
    base,
    sameFrame: (place) => sameFrameAs(place, actor, position),
    perceived: perceivedTarget,
    anothers: (thingId) => harmsAnother(state, policy, thingId, actor.objectId),
    travelTo: (place) => {
      if (sameCoordinates(position, place.pose.coordinates)) return 0n;
      const plan = movementPlan(place);
      return plan === undefined ? undefined : movementCompletionTime(plan.segment) - time;
    },
  })) {
    byTarget.set(`${candidate.action.kind}:${target.objectId}`, target);
    if (candidate.excludedReason === undefined) used.set(ref, "belief");
    candidates.push(candidate);
  }
  const eligible = candidates.filter((candidate) => candidate.excludedReason === undefined);
  const reflex = dry
    ? []
    : eligible.filter((candidate) => candidate.action.kind === "seek-shelter");
  const pool = reflex.length > 0 ? reflex : eligible;
  let selected = [...pool].sort(compareCandidates)[0];
  let nextDecisionDelay: bigint | undefined;
  let updatedRandom = randomState;
  const randomDraws: DecisionTrace["randomDraws"][number][] = [];
  const repertoire = utility.repertoire;
  let familySafety = false;
  let jitter = 0n;
  if (repertoire !== undefined) {
    if (randomState === undefined) throw new RangeError("repertoire scoring needs named streams");
    const choice = drawNamedRandomStream(randomState, repertoire.choiceStream);
    const timing = drawNamedRandomStream(choice.randomState, repertoire.timingStream);
    updatedRandom = timing.randomState;
    const unsigned = ticketOverride ?? choice.draw.rawValue + 2147483648n;
    const seededJitter = routineJitter(timing.draw.rawValue, repertoire.timingJitterMs);
    jitter = explore
      ? BigInt(
          explore(
            "timing",
            Math.min(2 ** 32, Number(repertoire.timingJitterMs) + 1),
            Number(seededJitter),
            String(timing.draw.drawIndex),
          ),
        )
      : seededJitter;
    randomDraws.push(
      ticketOverride === undefined
        ? choice.draw
        : { ...choice.draw, rawValue: unsigned - 2147483648n },
      jitter === seededJitter ? timing.draw : { ...timing.draw, rawValue: jitter - 2147483648n },
    );
    let ties = 1;
    nextDecisionDelay = policy.decisionIntervalMs + jitter;
    const ordered = state.entities
      .filter((target) => {
        if (
          target.objectId === actor.objectId ||
          !entityIsActive(target) ||
          target.movement?.status === "active" ||
          target.actor !== undefined ||
          !sameFrameAs(target, actor, position)
        )
          return false;
        const effective = targetEvidence(target);
        // Remembered alternatives affect the pool even when the draw picks another destination.
        for (const item of effective) used.set(item.ref, item.kind);
        return perceivedTarget(target) || effective.length > 0;
      })
      .sort((a, b) => (a.objectId < b.objectId ? -1 : a.objectId > b.objectId ? 1 : 0));
    const preference = (target: WorldEntity): number =>
      (actor.personality?.preferences.includes(target.objectId) ? 1 : 0) -
      (actor.personality?.aversions.includes(target.objectId) ? 1 : 0);
    const beliefConfidence = (target: WorldEntity): number =>
      Math.min(
        10000,
        targetEvidence(target).reduce(
          (sum, item) => sum + (item.kind === "belief" ? item.value : 0),
          0,
        ),
      );
    const comparePlaces = (a: WorldEntity, b: WorldEntity): number =>
      preference(b) - preference(a) || beliefConfidence(b) - beliefConfidence(a);
    const shelters = ordered
      .filter((target) => target.shelter !== undefined)
      .sort(
        (a, b) =>
          comparePlaces(a, b) || (a.objectId < b.objectId ? -1 : a.objectId > b.objectId ? 1 : 0),
      );
    const den = shelters[0];
    const places = ordered.filter(
      (target) =>
        target.shelter === undefined &&
        target.actor === undefined &&
        !sameCoordinates(position, target.pose.coordinates),
    );
    const authored: { candidate: RoutineCandidate; weight: bigint; duration: bigint }[] = [];
    for (const routine of repertoire.routines) {
      if (restNeeded && routine.kind === "rest") continue;
      let target: WorldEntity | undefined;
      const { where } = routine;
      if (typeof where === "object") {
        target = ordered.find((entity) => entity.objectId === where.objectId);
        if (!target) continue;
      } else if (where === "shelter") {
        if (den === undefined) continue;
        if (
          actor.locationId === den.objectId &&
          (!isProtectiveFamilyRefuge(policy, actor, den, position) ||
            reachedInPlace(actor, routine.kind, den, position, true))
        )
          continue;
        target = den;
      } else if (where === "outside" || where === "place") {
        if (where === "outside" && actor.locationId === undefined) continue;
        const currentDen = state.entities.find(
          (place) => place.objectId === actor.locationId && place.shelter !== undefined,
        );
        const reachable = places.filter(
          (place) =>
            !(
              where === "outside" &&
              currentDen !== undefined &&
              shelterMatches(actor, currentDen, place.pose.coordinates)
            ) && movementPlan(place) !== undefined,
        );
        if (reachable.length === 0) continue;
        const best = [...reachable].sort(comparePlaces)[0]!;
        const preferred = reachable.filter((place) => comparePlaces(place, best) === 0);
        ties *= preferred.length;
        target = preferred[Number(unsigned % BigInt(preferred.length))];
      }
      let travelMs = 0n;
      if (
        target !== undefined &&
        !reachedInPlace(
          actor,
          routine.kind,
          target,
          position,
          isProtectiveFamilyRefuge(policy, actor, target, position),
        )
      ) {
        const plan = movementPlan(target);
        if (plan === undefined) continue;
        travelMs = movementCompletionTime(plan.segment) - time;
      }
      const effective = target === undefined ? [] : targetEvidence(target);
      const perceived = target !== undefined && perceivedTarget(target);
      const expectation = effective.reduce((sum, item) => sum + BigInt(item.value), 0n);
      if (target !== undefined) {
        if (perceived) perceptionRefs.set(target.objectId, `perceived:${target.objectId}@${time}`);
        for (const item of effective) used.set(item.ref, item.kind);
      }
      const candidate: RoutineCandidate = Object.freeze({
        action: Object.freeze({
          kind: routine.kind,
          words: routine.words,
          habit: true as const,
          ...(target === undefined ? {} : { targetObjectId: target.objectId }),
        }),
        features: Object.freeze({
          ...base,
          travelMs,
          ...(target === undefined
            ? {}
            : {
                perceived: perceived ? 10000n : 0n,
                remembered: effective.some((item) => item.kind === "memory") ? 10000n : 0n,
                expectation: expectation > 10000n ? 10000n : expectation,
              }),
          ...(actor.personality === undefined || target === undefined
            ? {}
            : {
                personalityPreference: actor.personality.preferences.includes(target.objectId)
                  ? 10000n
                  : 0n,
                personalityAversion: actor.personality.aversions.includes(target.objectId)
                  ? 10000n
                  : 0n,
              }),
        }),
        score: 0n,
      });
      if (target !== undefined) byTarget.set(`${routine.kind}:${target.objectId}`, target);
      authored.push({ candidate, weight: BigInt(routine.weight), duration: routine.durationMs });
    }
    if (
      reflex.length === 0 &&
      comfort === "comfortable" &&
      authored.length > 0 &&
      !isBeliefAct(selected?.action.kind)
    ) {
      const totalWeight = authored.reduce((sum, item) => sum + item.weight, 0n);
      let ticket = unsigned % totalWeight;
      const winner = authored.find((item) => {
        if (ticket < item.weight) return true;
        ticket -= item.weight;
        return false;
      })!;
      if (explore && ticketOverride === undefined) {
        const key = String(choice.draw.drawIndex);
        let alternative: bigint | undefined;
        if (ties === 1) {
          const selectedIndex = explore("routine", authored.length, authored.indexOf(winner), key);
          if (authored[selectedIndex] !== winner)
            alternative = authored.slice(0, selectedIndex).reduce((n, item) => n + item.weight, 0n);
        } else {
          // The same draw selects both the target and the ticket. A common
          // period covers both without inventing independent combinations.
          const period = Math.min(2 ** 32, ties * Number(totalWeight));
          const ordinary = Number(unsigned) % period;
          const selectedTicket = explore("routine", period, ordinary, key);
          if (selectedTicket !== ordinary) alternative = BigInt(selectedTicket);
        }
        if (alternative !== undefined)
          return scoreTicket(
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
            alternative,
          );
      }
      // Keep trace ordering consistent with selection for ambiguity and Why consumers.
      selected = Object.freeze({ ...winner.candidate, score: (selected?.score ?? 0n) + 1n });
      nextDecisionDelay = winner.duration + jitter;
      candidates.push(...authored.map((item) => (item === winner ? selected! : item.candidate)));
    } else
      candidates.push(
        ...authored.map((item) =>
          Object.freeze({ ...item.candidate, excludedReason: "unavailable" }),
        ),
      );
  }
  for (const safety of utility.familySafety ?? []) {
    const refuge = state.entities.find((entity) => entity.objectId === safety.refugeObjectId);
    if (
      !refuge ||
      !isProtectiveFamilyRefuge(policy, actor, refuge, position) ||
      (safety.rainIntensityAtLeast !== undefined && !refuge.shelter?.rainProtection)
    )
      continue;
    const returning =
      actor.movement?.status === "active" &&
      actor.selectedAction?.habit &&
      actor.selectedAction.kind === safety.kind &&
      actor.selectedAction.targetObjectId === safety.refugeObjectId;
    if (returning || familySafetyTriggered(safety, refuge, state, policy, actor, time)) {
      const atRefugeAnchor = reachedInPlace(actor, safety.kind, refuge, position, true);
      const plan = atRefugeAnchor ? undefined : movementPlan(refuge);
      if (atRefugeAnchor || plan !== undefined) {
        const action: RoutineCandidate["action"] = atRefugeAnchor
          ? Object.freeze({ kind: "rest" as const })
          : Object.freeze({
              kind: safety.kind,
              words: safety.words,
              habit: true as const,
              targetObjectId: refuge.objectId,
            });
        const prior = candidates.find(
          (candidate) =>
            candidate.action.kind === action.kind &&
            candidate.action.targetObjectId === action.targetObjectId,
        );
        const effective = targetEvidence(refuge);
        const perceived = perceivedTarget(refuge);
        if (perceived) perceptionRefs.set(refuge.objectId, `perceived:${refuge.objectId}@${time}`);
        for (const item of effective) used.set(item.ref, item.kind);
        const expectation = effective.reduce((sum, item) => sum + BigInt(item.value), 0n);
        selected = Object.freeze({
          action,
          features: Object.freeze({
            ...base,
            ...(atRefugeAnchor
              ? {}
              : {
                  travelMs: movementCompletionTime(plan!.segment) - time,
                  perceived: perceived ? 10000n : 0n,
                  remembered: effective.some((item) => item.kind === "memory") ? 10000n : 0n,
                  expectation: expectation > 10000n ? 10000n : expectation,
                  ...(actor.personality === undefined
                    ? {}
                    : {
                        personalityPreference: actor.personality.preferences.includes(
                          refuge.objectId,
                        )
                          ? 10000n
                          : 0n,
                        personalityAversion: actor.personality.aversions.includes(refuge.objectId)
                          ? 10000n
                          : 0n,
                      }),
                }),
          }),
          score:
            candidates.reduce(
              (best, candidate) => (candidate.score > best ? candidate.score : best),
              0n,
            ) + 1n,
        });
        if (prior === undefined) candidates.push(selected);
        else candidates[candidates.indexOf(prior)] = selected;
        byTarget.set(`${safety.kind}:${refuge.objectId}`, refuge);
        nextDecisionDelay = policy.decisionIntervalMs + jitter;
        familySafety = true;
        break;
      }
    }
  }
  let chosenWork: WorkOption | undefined;
  if (work !== undefined && !familySafety && reflex.length === 0) {
    // A want done on a belief waits for idle time: only a need the actor seeks to meet holds work back.
    const seeks = eligible.some(({ action, score }) => !isBeliefAct(action.kind) && score > 0n);
    // A walk already under way to this work goes on; it ends when it ends.
    const walk = actor.movement?.status === "active" ? actor.movement : undefined;
    const walkTo = (action: RoutineCandidate["action"], target: WorldEntity) =>
      walk !== undefined && sameAction(actor.selectedAction, action) ? walk : movementPlan(target);
    const hungry = needs.meters.some(
      (meter) =>
        meter.relief === "food" &&
        meter.value >= Math.min(meter.urgent ?? Infinity, meter.harm ?? Infinity),
    );
    // Keep scoring needs even if a round step must retry indefinitely.
    const onRound = state.residentRounds?.some(
      (c) =>
        c.actorId === actor.objectId &&
        (c.steppedAt === time || ((c.index !== 0 || c.rejoining) && c.nextAt !== null)),
    );
    const committed = pendingTaskOf(state, actor.objectId) || orderCarriedBy(state, actor.objectId);
    const options =
      !onRound && !(committed && actor.errand) && (comfort === "comfortable" || !seeks)
        ? workOptions(
            state,
            actor,
            position,
            time,
            policy,
            (action, target) => walkTo(action, target) !== undefined,
            perceivedTarget,
            hungry,
            shopView,
            sites?.known ?? new Map(),
          )
        : [];
    const available = committed
      ? options.filter((option) => !option.destination && !option.errand)
      : options;
    const scored = available.map((option) => {
      const { action, target } = option;
      const plan = option.inPlace || target === undefined ? undefined : walkTo(action, target);
      const travelMs = plan === undefined ? 0n : movementCompletionTime(plan.segment) - time;
      const candidate: RoutineCandidate = Object.freeze({
        action,
        features: Object.freeze({ ...base, taskNeed: option.need, travelMs }),
        score:
          option.need * BigInt(work.weight) -
          (travelMs * BigInt(utility.travelWeight) * 10000n) / interval,
        ...(option.inPlace || plan !== undefined ? {} : { excludedReason: "unreachable" }),
      });
      if (target !== undefined) byTarget.set(`${action.kind}:${target.objectId}`, target);
      return { option, candidate, travelMs };
    });
    candidates.push(...scored.map((item) => item.candidate));
    const best = scored
      .filter(({ candidate }) => candidate.excludedReason === undefined && candidate.score > 0n)
      .sort((left, right) => compareCandidates(left.candidate, right.candidate))[0];
    if (best !== undefined) {
      selected = best.candidate;
      chosenWork = best.option;
      if (chosenWork.command?.type === "shop.pay" && chosenWork.target) {
        const id = chosenWork.target.objectId;
        perceptionRefs.set(id, `perceived:${id}@${time}`);
      }
      nextDecisionDelay = best.option.inPlace || best.travelMs < 1n ? work.turnMs : best.travelMs;
    } else {
      // Standing on a well or a crop is no reason to drink or eat from it.
      if (selected !== undefined && selected.score <= 0n) selected = candidates[0];
      const seeking = selected?.features.travelMs ?? 0n;
      const rest =
        selected && !selected.action.habit && selected.action.kind.startsWith("seek-")
          ? seeking < 1n
            ? work.turnMs
            : seeking
          : onRound || committed
            ? work.turnMs
            : workRest(policy, work, time);
      if (nextDecisionDelay === undefined || rest < nextDecisionDelay) nextDecisionDelay = rest;
    }
  }
  if (
    chosenWork === undefined &&
    selected?.action.kind === "stay" &&
    comfort === "comfortable" &&
    !familySafety &&
    reflex.length === 0 &&
    !(state.confrontations ?? []).some(
      (progress) =>
        (progress.phase === "tell" || progress.phase === "opening") &&
        (progress.residentId === actor.objectId || progress.playerId === actor.objectId),
    )
  ) {
    const destinations = (state.confrontationMemories ?? [])
      .filter((memory) => memory.residentId === actor.objectId)
      .flatMap((memory) => {
        const declaration = policy.confrontations?.find((item) => item.id === memory.id);
        const target = state.entities.find(
          (entity) => entity.objectId === declaration?.outcomes[memory.outcome].residentTo,
        );
        if (
          !target ||
          !entityIsActive(target) ||
          target.actor !== undefined ||
          target.shelter !== undefined ||
          !sameFrameAs(target, actor, position)
        )
          return [];
        return cognition
          .filter((item) => item.kind === "memory" && item.targetObjectId === target.objectId)
          .map((evidence) => ({ target, evidence }));
      })
      .sort((a, b) =>
        a.evidence.effectiveAt !== b.evidence.effectiveAt
          ? a.evidence.effectiveAt > b.evidence.effectiveAt
            ? -1
            : 1
          : a.evidence.ref < b.evidence.ref
            ? -1
            : a.evidence.ref > b.evidence.ref
              ? 1
              : 0,
      );
    const destination = destinations.find(
      ({ target }) =>
        sameCoordinates(position, target.pose.coordinates) || movementPlan(target) !== undefined,
    );
    if (destination) {
      const { target, evidence } = destination;
      const plan = sameCoordinates(position, target.pose.coordinates)
        ? undefined
        : movementPlan(target);
      selected = Object.freeze({
        action: Object.freeze({ kind: "confront" as const, targetObjectId: target.objectId }),
        features: Object.freeze({
          ...base,
          travelMs: plan ? movementCompletionTime(plan.segment) - time : 0n,
          perceived: perceivedTarget(target) ? 10000n : 0n,
          remembered: 10000n,
          expectation: BigInt(evidence.value),
        }),
        score: 1n,
      });
      candidates.push(selected);
      byTarget.set(`confront:${target.objectId}`, target);
      used.set(evidence.ref, "memory");
    }
  }
  if (work && resident?.restObjectId && work.hours && policy.environment?.dayLengthMs) {
    const now = timeOfDayAt(policy, time);
    const { startMs, endMs } = work.hours;
    const until =
      now < startMs
        ? startMs - now
        : now < endMs
          ? endMs - now
          : policy.environment.dayLengthMs - now + startMs;
    if (
      chosenWork?.action.kind === "rest" ||
      nextDecisionDelay === undefined ||
      until < nextDecisionDelay
    )
      nextDecisionDelay = until;
  }
  if (selected === undefined) throw new RangeError("routine has no eligible invariant-safe action");
  const refs = (kind: "belief" | "memory") =>
    Object.freeze(
      [...used.entries()]
        .filter(([, itemKind]) => itemKind === kind)
        .map(([ref]) => ref)
        .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)),
    );
  const targetId = selected.action.targetObjectId;
  const trace: DecisionTrace = Object.freeze({
    schemaVersion: 1,
    objectId: actor.objectId,
    inputRevision: state.revision,
    simulationTime: time,
    policyVersion: utilityPolicyVersion(policy.version),
    selectionTier: familySafety || reflex.length > 0 ? ("reflex" as const) : ("utility" as const),
    candidates: Object.freeze(candidates),
    selectedAction: selected.action,
    perceptionRefs: Object.freeze(
      [...perceptionRefs.entries()]
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([, ref]) => ref),
    ),
    beliefRefs: refs("belief"),
    memoryRefs: refs("memory"),
    randomDraws: Object.freeze(randomDraws),
    outcomeLinks: Object.freeze([]),
  });
  return Object.freeze({
    trace,
    ...(repertoire === undefined || updatedRandom === undefined
      ? {}
      : { randomState: updatedRandom }),
    ...(nextDecisionDelay === undefined ? {} : { nextDecisionDelay }),
    ...(sites?.update && { workSites: sites.update }),
    ...(chosenWork === undefined ? {} : { work: chosenWork }),
    target:
      targetId === undefined ? undefined : byTarget.get(`${selected.action.kind}:${targetId}`),
  });
}
