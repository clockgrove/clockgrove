import {
  isCharacter,
  type ThingWant,
  taskBodies,
  type WorldEntity,
  type WorldState,
  withContents,
} from "@clockgrove/domain";
import {
  type LiveWorld,
  type OutOfReach,
  type ThingLookup,
  visitorItemById,
  type WorldSemanticEvent,
} from "@clockgrove/kernel";
import type { LivePartition } from "../live-partition.js";
import type { VisitorHoldings } from "../visitor/mobility.js";
import type { InstalledVisitorPolicy } from "../visitor-command.js";

/** Each thing in both states, as it was and as it is. */
export function* thingPairs(before: WorldState, after: WorldState): Iterable<ThingPair> {
  const next = new Map(after.entities.map((entity) => [entity.objectId, entity]));
  for (const entity of before.entities) {
    const updated = next.get(entity.objectId);
    if (updated) yield [entity, updated];
  }
}

type ThingPair = readonly [before: WorldEntity, after: WorldEntity];

/**
 * Who and what went to another room together (`gone`), and which of them the policy's ceilings are
 * not asked of again (`walkers`). Those of a promise were judged when it was made, and it is broken
 * off if anything was put in them since, so the world's clock is not refused for them. Of those who
 * went by a character's own rule only the bodies were (`goingAlong`): each thing is asked of still.
 */
export function goneTogether(
  events: readonly WorldSemanticEvent[],
  /** The world before the step, or the place of it the step ran on, which holds all who go. */
  before: () => WorldState,
): { readonly gone: ReadonlySet<string>; readonly walkers: ReadonlySet<string> } {
  const gone = new Set<string>();
  const walkers = new Set<string>();
  for (const event of events) {
    if (event.type === "social.promise-kept" && event.payload.task) {
      const { entities } = before();
      for (const id of withContents(entities, taskBodies(event.payload, entities))) {
        gone.add(id);
        walkers.add(id);
      }
    } else if (event.type === "character.arrived") {
      const { objectId, along = [] } = event.payload;
      const { entities } = before();
      const bodies = new Set<string>([objectId, ...along]);
      for (const id of withContents(entities, bodies)) gone.add(id);
      for (const entity of entities)
        if (bodies.has(entity.objectId) && isCharacter(entity)) walkers.add(entity.objectId);
    }
  }
  return { gone, walkers };
}

const mobilityCeilings = (policy: InstalledVisitorPolicy["policy"]) =>
  new Map((policy.mobility?.archetypes ?? []).map(({ id, mobility }) => [id, mobility]));

/**
 * What the kernel's own containment does not say about the things its characters want: which a
 * visitor carries, and which the visitor policy fixes in place. Without it, an act of the world's
 * own would be refused whole after the kernel ran, and the world's time with it.
 */
export function outOfReach(
  wants: readonly ThingWant[] | undefined,
  thing: ThingLookup,
  holdings: VisitorHoldings | undefined,
  policy: InstalledVisitorPolicy["policy"] | undefined,
): { readonly outOfReach?: OutOfReach } {
  if (wants === undefined) return {};
  const carried = (holdings?.possessions ?? []).map(({ objectId }) => objectId);
  const ceilings = policy?.mobility === undefined ? undefined : mobilityCeilings(policy);
  const fixed =
    policy === undefined || ceilings === undefined
      ? []
      : [...new Set(wants.map(({ thingId }) => thingId))].filter((id) => {
          const entity = thing(id);
          return (
            entity !== undefined &&
            visitorItemById(policy, id) !== undefined &&
            ceilingOf(entity, ceilings) === "anchored"
          );
        });
  return carried.length + fixed.length === 0 ? {} : { outOfReach: { carried, fixed } };
}

/** How far a thing may move; undefined when the visitor policy says nothing of it. */
function ceilingOf(entity: WorldEntity, ceilings: ReadonlyMap<string, string>): string | undefined {
  return (
    ceilings.get(entity.archetypeId.split("@")[0]!) ??
    (entity.containment?.kind === "object" ? "anchored" : undefined)
  );
}

export function exceedsMobilityCeiling(
  things: Iterable<ThingPair>,
  policy: InstalledVisitorPolicy["policy"],
  judged: ReadonlySet<string>,
) {
  if (!policy.mobility) return false;
  const ceilings = mobilityCeilings(policy);
  for (const [entity, updated] of things)
    if (
      !judged.has(entity.objectId) &&
      visitorItemById(policy, entity.objectId) !== undefined &&
      exceedsCeiling(entity, updated, ceilings)
    )
      return true;
  return false;
}

function exceedsCeiling(
  entity: WorldEntity,
  updated: WorldEntity,
  ceilings: ReadonlyMap<string, string>,
): boolean {
  const ceiling = ceilingOf(entity, ceilings) ?? ceilingOf(updated, ceilings);
  if (ceiling === undefined) return false;
  if (updated.containment?.kind !== entity.containment?.kind) return true;
  if (entity.spaceId !== updated.spaceId) return ceiling !== "world";
  return (
    ceiling === "anchored" &&
    (updated.containment?.containerId !== entity.containment?.containerId ||
      updated.pose.frameId !== entity.pose.frameId ||
      updated.pose.frameVersion !== entity.pose.frameVersion ||
      entity.pose.coordinates.some(
        (coordinate, index) => updated.pose.coordinates[index] !== coordinate,
      ))
  );
}

type ThingChange = readonly [before: WorldEntity | undefined, after: WorldEntity | undefined];

/** Every thing of either state, as it was and as it is. */
export function* everyThing(before: WorldState, after: WorldState): Iterable<ThingChange> {
  const next = new Map(after.entities.map((entity) => [entity.objectId, entity]));
  for (const entity of before.entities) {
    yield [entity, next.get(entity.objectId)];
    next.delete(entity.objectId);
  }
  for (const entity of next.values()) yield [undefined, entity];
}

/** The things an act on a live world changed, made or removed, and everything possessed. */
export function* possessionsAndChanges(
  live: LivePartition,
  world: LiveWorld,
  holdings: VisitorHoldings,
): Iterable<ThingChange> {
  for (const { table, before, after } of live.changes())
    if (table === "thing")
      yield [before as WorldEntity | undefined, after as WorldEntity | undefined];
  for (const thing of world.within(holdings.possessions.map(({ objectId }) => objectId)))
    yield [thing, thing];
}

// Kernel parents stop at an inventory root. Only visitor commands may change that subtree.
export function changesPossessions(
  things: Iterable<ThingChange>,
  before: ThingLookup,
  holdings: VisitorHoldings,
  judged: ReadonlySet<string>,
) {
  const held = new Set<string>(holdings.possessions.map(({ objectId }) => objectId));
  function possessed(id: string | undefined) {
    while (id !== undefined) {
      if (held.has(id)) return true;
      id = before(id)?.containment?.containerId;
    }
    return false;
  }
  for (const [entity, after] of things) {
    if (entity && judged.has(entity.objectId)) continue;
    const updated = after?.lifecycle?.status === "retired" ? undefined : after;
    if (
      entity &&
      (!updated ||
        updated.spaceId !== entity.spaceId ||
        updated.containment?.kind !== entity.containment?.kind ||
        updated.containment?.containerId !== entity.containment?.containerId ||
        (!entity.conversationMode && updated.conversationMode)) &&
      possessed(entity.objectId)
    )
      return true;
    const parent = updated?.containment?.containerId;
    if (parent !== entity?.containment?.containerId && possessed(parent)) return true;
  }
  return false;
}

/** The things an act on a live world changed and did not make or remove. */
export function changedThings(live: LivePartition): readonly ThingPair[] {
  return live
    .changes()
    .flatMap(({ table, before, after }) =>
      table === "thing" && before !== undefined && after !== undefined
        ? [[before as WorldEntity, after as WorldEntity] as const]
        : [],
    );
}
