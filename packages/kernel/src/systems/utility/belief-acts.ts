import type { SimTimeMs } from "@clockgrove/contracts";
import {
  type BeliefActKind,
  entityIsActive,
  type LearnedWhereabouts,
  type RoutineCandidate,
  type UtilityPolicy,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";
import { canBeCarried, entitiesById, standsAtItsPose } from "../../world/things.js";

/** What a decision knows of its actor and its walks, from the scorer. */
interface BeliefActScoring {
  readonly state: WorldState;
  readonly actor: WorldEntity;
  readonly time: SimTimeMs;
  readonly utility: UtilityPolicy;
  readonly decisionIntervalMs: bigint;
  readonly whereabouts: readonly LearnedWhereabouts[];
  readonly base: Readonly<Record<string, bigint>>;
  readonly sameFrame: (place: WorldEntity) => boolean;
  readonly perceived: (place: WorldEntity) => boolean;
  /** Whether taking the thing would take what is someone else's without their yes. */
  readonly anothers: (thingId: string) => boolean;
  /** Milliseconds to the place, or undefined when no walk reaches it. */
  readonly travelTo: (place: WorldEntity) => bigint | undefined;
}

export interface BeliefActCandidate {
  readonly candidate: RoutineCandidate;
  /** The belief the act would be done on. */
  readonly ref: string;
  readonly target: WorldEntity;
}

/**
 * The acts the world's `wants` give this actor: it looks where it was told and has not seen for
 * itself, takes the thing where it believes it is, and puts what it holds where it is wanted. Of the
 * places it believes the thing to be it goes by the surest it can walk to. The score is the want's
 * weight less the walk: decision traces are public, so nothing in a candidate says how sure it is.
 *
 * Only the actor's beliefs say where the thing is. Of the world this reads the places themselves and
 * what the actor's own hands hold, never where a thing it does not hold really is: a false belief
 * scores exactly as a true one does, and without a belief there is no act. A place that can itself
 * be carried is known only while the actor sees it standing there.
 */
export function beliefActCandidates(input: BeliefActScoring): readonly BeliefActCandidate[] {
  const { state, actor, time, utility, base } = input;
  const wants = (utility.wants ?? []).filter((want) => want.actorId === actor.objectId);
  if (wants.length === 0) return [];
  const mine = input.whereabouts.filter(
    (belief) => belief.actorId === actor.objectId && belief.effectiveAt <= time,
  );
  const held = new Set<string>(
    state.entities
      .filter((entity) => entity.containment?.containerId === actor.objectId)
      .map((entity) => entity.objectId),
  );
  const handsFull = held.size >= (actor.containment?.capacity ?? 0);
  const byId = entitiesById(state.entities);
  const made: BeliefActCandidate[] = [];
  for (const want of wants) {
    const believed = mine.filter((belief) => belief.thingId === want.thingId);
    /** Whether the actor could do it. */
    const offer = (kind: BeliefActKind, placeId: string, belief: LearnedWhereabouts): boolean => {
      const target = byId.get(placeId);
      if (target === undefined || target.objectId === want.thingId) return false;
      const sameFrame = input.sameFrame(target);
      const usable =
        entityIsActive(target) &&
        target.needs === undefined &&
        target.movement?.status !== "active" &&
        !(kind === "take-thing" && handsFull);
      const perceived = input.perceived(target);
      const located = !canBeCarried(target) || (perceived && standsAtItsPose(byId, target));
      const travelMs = sameFrame && located && usable ? input.travelTo(target) : 0n;
      const excludedReason = !sameFrame
        ? "outside-current-space-or-frame"
        : !located
          ? "not-perceived"
          : !usable
            ? "unavailable"
            : kind === "take-thing" && input.anothers(want.thingId)
              ? "anothers"
              : travelMs === undefined
                ? "unreachable"
                : undefined;
      const walk = travelMs ?? 0n;
      made.push({
        ref: belief.ref,
        target,
        candidate: Object.freeze({
          action: Object.freeze({
            kind,
            targetObjectId: target.objectId,
            thingId: want.thingId,
            beliefRef: belief.ref,
          }),
          features: Object.freeze({
            ...base,
            travelMs: walk,
            perceived: perceived ? 10000n : 0n,
          }),
          score:
            10000n * BigInt(want.weight) -
            (walk * BigInt(utility.travelWeight) * 10000n) / input.decisionIntervalMs,
          ...(excludedReason === undefined ? {} : { excludedReason }),
        }),
      });
      return excludedReason === undefined;
    };
    if (held.has(want.thingId)) {
      const holding = believed.find((belief) => belief.placeId === actor.objectId);
      if (want.placeId !== undefined && holding !== undefined)
        offer("put-thing", want.placeId, holding);
      continue;
    }
    const settled = believed.find((belief) => belief.placeId === want.placeId);
    const kind = want.want === "look" ? "look-for" : "take-thing";
    const surestFirst = believed
      .filter(
        (belief) =>
          belief.placeId !== actor.objectId &&
          (want.want === "look"
            ? !belief.seen
            : settled === undefined || settled.value < belief.value),
      )
      .sort((left, right) => right.value - left.value);
    let surest: number | undefined;
    for (const belief of surestFirst) {
      if (surest !== undefined && belief.value < surest) break;
      if (offer(kind, belief.placeId, belief)) surest = belief.value;
    }
  }
  return made;
}
