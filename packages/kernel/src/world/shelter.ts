import type { ObjectId } from "@clockgrove/contracts";
import {
  coverIntervals,
  type MovementRecord,
  movementCompletionTime,
  sameCoordinates,
  shelterMatches,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";
import { canonicalSerialize } from "../canonical.js";
import { coversWalk } from "../systems/utility/score.js";
import type { worldContinuousAt } from "./continuous.js";
import { needRoom } from "./executing.js";
import type { WorldContext } from "./input.js";
import type { physicalEmitter } from "./results.js";
import { active } from "./things.js";

/**
 * Where an actor that has stopped moving at `position` is: an active shelter standing there in its
 * space and frame, other than itself (a moved shelter is never inside itself), else open ground
 * (null). Where several shelters stand together, the actor keeps the one it is in, else takes
 * `preferred` (the shelter it sought), else the first by object id.
 */
export function shelterAt(
  state: WorldState,
  actor: WorldEntity,
  position: readonly bigint[],
  preferred?: string,
): string | null {
  needRoom(actor.spaceId);
  const here = state.entities
    .filter((entity) => shelterMatches(actor, entity, position))
    .map((entity) => entity.objectId as string);
  for (const kept of [actor.locationId, preferred])
    if (kept !== undefined && kept !== null && here.includes(kept)) return kept;
  return here[0] ?? null;
}
/** The whole milliseconds of a walk that a shelter's declared cover covers (`coverIntervals`). */
function walkCover(shelter: WorldEntity, movement: MovementRecord) {
  return coverIntervals(
    movement.segment,
    shelter.pose.coordinates,
    shelter.shelter?.coverRadius as bigint,
  );
}
/**
 * Where a movement puts its mover as it sets out, or `undefined` when its location does not change
 * then. A zero-length movement never changes it. A mover the world time follows (`followed`: a
 * needs actor under a utility policy) is, at the walk's first millisecond, in the shelter whose
 * declared cover it is under (`coversWalk`; the one it is in, else the first by object id) or on
 * open ground. Any other mover's walk is not followed past its command's events, so it keeps its
 * shelter only when every waypoint stays within that shelter's cover (a ball, so the straight legs
 * between them do too), and is otherwise unlocated as it sets out.
 */
export function startLocation(
  state: WorldState,
  actor: WorldEntity,
  movement: MovementRecord,
  followed: boolean,
): string | null | undefined {
  if (!leavesStart(movement)) return undefined;
  needRoom(actor.spaceId);
  const here = actor.locationId ?? null;
  const location =
    here === null ? undefined : state.entities.find((entity) => entity.objectId === here);
  if (!followed) {
    if (here === null) return undefined;
    return location?.shelter?.coverRadius !== undefined &&
      movement.segment.waypoints.every((point) => shelterMatches(actor, location, point))
      ? undefined
      : null;
  }
  const start = movement.segment.startTime;
  const under = (shelter: WorldEntity): boolean =>
    coversWalk(actor, shelter, movement) && walkCover(shelter, movement)[0]?.[0] === start;
  if (location !== undefined && under(location)) return undefined;
  const next =
    state.entities
      .filter(under)
      .map((entity) => entity.objectId as string)
      .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))[0] ?? null;
  return next === here ? undefined : next;
}
/**
 * The location changes of a walk under declared covers after `from` and before it completes. At
 * each whole millisecond its exact path enters or leaves a shelter's cover (`coverIntervals`), the
 * walker is in the shelter whose cover it is under (the one it is in, else the first by object
 * id) or on open ground; a change is listed where that differs from where it is. Where it stops,
 * the stopping rule places it as before.
 */
export function coverChanges(
  state: WorldState,
  actor: WorldEntity,
  movement: MovementRecord,
  from: bigint,
  followed: boolean,
): readonly { readonly time: bigint; readonly locationId: string | null }[] {
  if (!followed || !leavesStart(movement)) return [];
  const end = movementCompletionTime(movement.segment);
  const covers = state.entities
    .filter((entity) => coversWalk(actor, entity, movement))
    .map((entity) => ({ objectId: entity.objectId as string, spans: walkCover(entity, movement) }))
    .filter((cover) => cover.spans.length > 0)
    .sort((left, right) =>
      left.objectId < right.objectId ? -1 : left.objectId > right.objectId ? 1 : 0,
    );
  const times = [
    ...new Set(
      covers.flatMap((cover) => cover.spans.flatMap(([enter, leave]) => [enter, leave + 1n])),
    ),
  ]
    .filter((time) => time > from && time < end)
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  const changes: { time: bigint; locationId: string | null }[] = [];
  let where: string | null = actor.locationId ?? null;
  for (const time of times) {
    const under = covers
      .filter((cover) => cover.spans.some(([enter, leave]) => enter <= time && time <= leave))
      .map((cover) => cover.objectId);
    const next = where !== null && under.includes(where) ? where : (under[0] ?? null);
    if (next === where) continue;
    changes.push({ time, locationId: next });
    where = next;
  }
  return changes;
}
/**
 * Where a walker is at `at` when a shelter is created, retired, sets out or stops mid-walk. A
 * zero-length walk is placed by the stopping rule at its pose. A walker the world time follows is
 * in the shelter whose declared cover its path is under at that millisecond (`coversWalk`; the one
 * it is in, else the first by object id) or on open ground, as `coverChanges` places it at a
 * boundary. Any other walker keeps its shelter only while that shelter still covers the walk.
 */
export function walkLocationAt(
  state: WorldState,
  actor: WorldEntity,
  movement: MovementRecord,
  at: bigint,
  followed: boolean,
): string | null {
  if (!leavesStart(movement)) return shelterAt(state, actor, actor.pose.coordinates);
  const here = actor.locationId ?? null;
  if (!followed) {
    const location = state.entities.find((entity) => entity.objectId === here);
    return location !== undefined && coversWalk(actor, location, movement) ? here : null;
  }
  const under = state.entities
    .filter(
      (entity) =>
        coversWalk(actor, entity, movement) &&
        walkCover(entity, movement).some(([enter, leave]) => enter <= at && at <= leave),
    )
    .map((entity) => entity.objectId as string)
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  return here !== null && under.includes(here) ? here : (under[0] ?? null);
}
/** Whether a movement takes its mover off the point it starts from (a zero-length one does not). */
export function leavesStart(movement: MovementRecord): boolean {
  const [first, ...rest] = movement.segment.waypoints;
  return rest.some((point) => !sameCoordinates(point, first!));
}
export function shelterOccupancyChanges(
  state: WorldState,
  after: WorldState,
  shelterId: string,
  followsWalkers: boolean,
  placed = false,
) {
  const shelter = after.entities.find((entity) => entity.objectId === shelterId);
  // A walker the world time follows (a needs actor under a utility policy) is placed by the
  // cover rule at this millisecond, so a cover created over it locates it; any walker in a
  // retired shelter leaves it (`walkLocationAt`).
  const followed = (entity: WorldEntity): boolean => followsWalkers && entity.needs !== undefined;
  return (placed ? after.entities : state.entities)
    .filter(
      (entity) =>
        active(entity) &&
        (entity.movement?.status === "active"
          ? entity.objectId !== shelterId && (followed(entity) || entity.locationId === shelterId)
          : entity.objectId === shelterId ||
            entity.locationId === shelterId ||
            (shelter !== undefined && shelterMatches(entity, shelter))),
    )
    .map((occupant) => ({
      occupant,
      locationId:
        occupant.movement?.status === "active"
          ? walkLocationAt(
              after,
              occupant,
              occupant.movement,
              state.simulationTime,
              followed(occupant),
            )
          : shelterAt(after, occupant, occupant.pose.coordinates),
    }))
    .filter(({ occupant, locationId }) => (occupant.locationId ?? null) !== locationId);
}
export function settleOccupant(
  state: WorldState,
  continuous: ReturnType<typeof worldContinuousAt>,
  emit: ReturnType<typeof physicalEmitter>,
  occupant: WorldEntity,
) {
  const at = state.simulationTime;
  const objectId = occupant.objectId;
  const needs = continuous.needs.find((entry) => entry.objectId === objectId)?.needs;
  if (needs !== undefined && canonicalSerialize(needs) !== canonicalSerialize(occupant.needs))
    emit({ type: "needs.changed", payload: { objectId, ...needs } });
  const wellbeing = continuous.wellbeing.find((entry) => entry.objectId === objectId);
  const entry = state.wellbeing?.entries.find((item) => item.objectId === objectId);
  if (wellbeing !== undefined && entry !== undefined && entry.integratedAt !== at)
    emit({ type: "wellbeing.integrated", payload: { ...wellbeing, integratedAt: at } });
  const growth = continuous.plants.find((item) => item.objectId === objectId);
  if (growth !== undefined)
    emit({ type: "growth.integrated", payload: { ...growth, integratedAt: at } });
}
export function emitOccupantLocation(
  context: WorldContext,
  emit: ReturnType<typeof physicalEmitter>,
  objectId: ObjectId,
  locationId: string | null,
) {
  emit({
    type: "location.changed",
    payload: { objectId, locationId, planId: context.command.commandId },
  });
}
