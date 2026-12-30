import {
  LIFECYCLE_MAX_LINEAGE,
  sameCoordinates,
  shelterMatches,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";
import { isAsh } from "../visitor/ash.js";

/**
 * The needs actors that are still alive. Without lifecycle state nothing ever dies, so every needs
 * actor is returned and non-lifecycle behavior is unchanged.
 */
export function livingActorsOf(state: WorldState): WorldEntity[] {
  return state.entities.filter(
    (entity) =>
      entity.needs !== undefined &&
      (state.lifecycle === undefined || entity.lifecycle?.status !== "dead"),
  );
}

/** Pending births, which keep their room among the things a world may hold. */
export function gestatingCount(state: WorldState) {
  let pending = 0;
  for (const entry of state.lifecycle?.entries ?? []) if (entry.gestation !== null) pending++;
  return pending;
}

export function active(entity: WorldEntity): boolean {
  return entity.lifecycle === undefined || entity.lifecycle.status === "active";
}
/** A consumed thing stays in the world but cannot take part in an exchange. */
export function availableForExchange(entity: WorldEntity): boolean {
  return active(entity) && !entity.useCondition?.consumed;
}

export function entityPath(state: WorldState, entity: WorldEntity): string {
  return `state.entities[${state.entities.indexOf(entity)}]`;
}
/** Each object id's first entity, as `entities.find` would return it. */
export function entitiesById(entities: readonly WorldEntity[]): ReadonlyMap<string, WorldEntity> {
  const byId = new Map<string, WorldEntity>();
  for (const entity of entities) if (!byId.has(entity.objectId)) byId.set(entity.objectId, entity);
  return byId;
}
/** The object and everything it is inside, innermost first. */
export function containmentPath(
  byId: ReadonlyMap<string, WorldEntity>,
  id: string,
): readonly string[] {
  const path: string[] = [];
  let at: string | undefined = id;
  while (at !== undefined && !path.includes(at)) {
    path.push(at);
    at = byId.get(at)?.containment?.containerId;
  }
  return path;
}

export function samePose(left: WorldEntity, right: WorldEntity): boolean {
  return (
    left.pose.frameId === right.pose.frameId &&
    left.pose.frameVersion === right.pose.frameVersion &&
    sameCoordinates(left.pose.coordinates, right.pose.coordinates)
  );
}

/** Whether a place can itself be carried off, so that knowing of it is not knowing where it is. */
export function canBeCarried(place: WorldEntity): boolean {
  return (
    place.containment !== undefined &&
    place.shelter === undefined &&
    place.portal === undefined &&
    place.blockingRadius === undefined
  );
}

/**
 * Whether a place is where its pose says. Containment leaves the pose of what it moves behind, so a
 * place in anyone's hands is not there, nor is one that can be carried and is inside something
 * standing elsewhere.
 */
export function standsAtItsPose(
  byId: ReadonlyMap<string, WorldEntity>,
  place: WorldEntity,
): boolean {
  const path = containmentPath(byId, place.objectId);
  if (path.some((id) => byId.get(id)?.needs !== undefined)) return false;
  const outermost = byId.get(path.at(-1)!);
  return (
    !canBeCarried(place) ||
    outermost === undefined ||
    outermost.objectId === place.objectId ||
    samePose(outermost, place) ||
    shelterMatches(place, outermost)
  );
}

export function children(state: WorldState, id: string): readonly WorldEntity[] {
  return state.entities.filter((entity) => entity.containment?.containerId === id);
}

/** The state's own fields, to check one new thing against: nothing in them names another thing. */
export function withoutThings(state: WorldState): Omit<WorldState, "entities"> {
  const { entities: _entities, assetBindings: _bindings, ...own } = state;
  return own;
}

export function canRetire(state: WorldState, entity: WorldEntity) {
  return entity.needs === undefined && children(state, entity.objectId).length === 0;
}

/**
 * Whether `state` lost an entity of `initial` other than the way #358 lets one leave: a dead actor
 * moved to the lifecycle lineage, or, while that lineage is at its bound, gone altogether (one call
 * can move a dead actor at one birth and evict it from the full lineage at a later birth), or an
 * amount an act made that nothing is left of, whose units conservation accounts for. `departed` are
 * those the act's own `place.departed` took to another place. Shared by
 * `object.immutable-scope@1` and `movement.scope@5`.
 */
export function removedEntityDisagreement(
  initial: WorldState,
  state: WorldState,
  departed: readonly string[] = [],
): boolean {
  const kept = new Set<string>([...state.entities.map((entity) => entity.objectId), ...departed]);
  const lineage = state.lifecycle?.lineage ?? [];
  for (const dead of lineage) kept.add(dead.objectId);
  const full = lineage.length >= LIFECYCLE_MAX_LINEAGE;
  return initial.entities.some(
    (entity) =>
      !kept.has(entity.objectId) && !entity.made && !(full && entity.lifecycle?.status === "dead"),
  );
}
/** The holder `objectId` when it is `actorId` itself or carried, through containment, by it. */
// package-export
export function heldBy(
  state: WorldState,
  objectId: string,
  actorId: string,
): WorldEntity | undefined {
  const holder = state.entities.find((entry) => entry.objectId === objectId);
  let ancestor: WorldEntity | undefined = holder;
  const seen = new Set<string>();
  while (ancestor !== undefined && ancestor.objectId !== actorId && !seen.has(ancestor.objectId)) {
    if (!active(ancestor)) return undefined;
    seen.add(ancestor.objectId);
    ancestor = state.entities.find(
      (entry) => entry.objectId === ancestor!.containment?.containerId,
    );
  }
  return ancestor?.objectId === actorId && active(holder!) ? holder : undefined;
}
/**
 * The first object of `kind`, by id, that `actorId` carries, at any depth; never a plant. A
 * grower's can and basket.
 */
export function carriedHolder(
  state: WorldState,
  actorId: string,
  kind: "food" | "water",
): string | undefined {
  const byId = new Map<string, WorldEntity>(state.entities.map((entry) => [entry.objectId, entry]));
  const plants = new Set<string>(state.ecology?.plants.map((entry) => entry.objectId));
  const carried = (entry: WorldEntity): boolean => {
    const seen = new Set<string>();
    let at: WorldEntity | undefined = entry;
    while (at !== undefined && active(at) && !seen.has(at.objectId)) {
      seen.add(at.objectId);
      const container: string | undefined = at.containment?.containerId;
      if (container === actorId) return true;
      at = byId.get(container ?? "");
    }
    return false;
  };
  return state.entities
    .filter(
      (entry) =>
        !isAsh(state, entry.objectId) &&
        entry.resource?.kind === kind &&
        !plants.has(entry.objectId) &&
        carried(entry),
    )
    .map((entry) => entry.objectId as string)
    .sort()[0];
}
