import {
  isBuiltInKind,
  isCharacter,
  orderPlace,
  type ThingWant,
  taskBodies,
  underWay,
  type WorldEntity,
  type WorldState,
  withContents,
} from "@clockgrove/domain";
import {
  type LiveWorld,
  litFrom,
  type OrderFacts,
  type OutOfReach,
  type ThingLookup,
  visitorItemById,
  type WorldSemanticEvent,
} from "@clockgrove/kernel";
import type { JournalExecuteRequest } from "../journal.js";
import type { LivePartition } from "../live-partition.js";
import type { VisitorHoldings } from "../visitor/mobility.js";
import type { InstalledVisitorPolicy } from "../visitor-command.js";
import type { LockedPartitionState } from "./types.js";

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
 * not asked of again (`walkers`). Those of a promise or an order were judged when it was made, and
 * nobody goes if anything was put in them since, so the world's clock is not refused for them. Of those who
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
    } else if (event.type.startsWith("order.")) {
      const { orderId, moved, fetched } = event.payload as {
        readonly orderId: string;
        readonly moved?: readonly string[];
        readonly fetched?: string;
      };
      // What was fetched is in the carrier's hands, and is put down where they end.
      const { entities, orders } = before();
      const held = fetched ?? orders?.find((order) => order.orderId === orderId)?.fetched;
      for (const id of [
        ...(moved ?? []),
        ...(held === undefined ? [] : withContents(entities, [held])),
      ]) {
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

/** What a step reads beside the world for the orders under way; nothing in a world without any. */
export function orderFacts(
  { orders }: Pick<WorldState, "orders">,
  {
    holdings,
    visitorSenses,
    visitorListeners,
  }: Pick<LockedPartitionState, "holdings" | "visitorSenses" | "visitorListeners">,
  policy: InstalledVisitorPolicy["policy"] | undefined,
): { readonly orderFacts?: OrderFacts } {
  const going = orders?.filter(underWay) ?? [];
  if (going.length === 0) return {};
  const possessions = holdings?.possessions ?? [];
  const places = new Set(
    going.flatMap((order) => (order.stage === "out" ? orderPlace(order) : [])),
  );
  const dark = [...places].flatMap((spaceId) => {
    const lit = policy && litFrom(policy, spaceId);
    return lit === undefined ? [] : [{ spaceId, litFrom: lit }];
  });
  return {
    orderFacts: {
      carried: possessions.map(({ objectId }) => objectId),
      holding: possessions.flatMap(({ holder }) =>
        holder.kind === "character" ? [holder.objectId] : [],
      ),
      dark,
      burning: dark.length > 0 ? (visitorSenses?.burning ?? []) : [],
      present: (visitorListeners ?? []).map(({ personaId, spaceId }) => ({ personaId, spaceId })),
    },
  };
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

/**
 * Whether an act that is no visitor's own reads who holds what: it could change what is in a visitor's
 * hands, or it sends a character away with what it holds.
 */
export function readsPossessions({
  type,
  payload,
}: Pick<JournalExecuteRequest["command"], "type" | "payload">): boolean {
  const kind = (payload as { kind?: unknown } | null)?.kind;
  return (
    type.startsWith("containment.") ||
    type === "character.go" ||
    type === "object.retire" ||
    type === "object.create" ||
    type === "world.space.move" ||
    type.startsWith("world.component.") ||
    type.startsWith("world.entity.") ||
    // Units of a kind the pack declares; food and water are poured from hand to hand as ever.
    type.startsWith("amount.") ||
    ((type.startsWith("resource.") || type === "object.give" || type === "boundary.exchange") &&
      typeof kind === "string" &&
      !isBuiltInKind(kind))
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

/** Whether an amount of a declared kind is no longer as many; food and water are poured as ever. */
function takesUnits({ resource }: WorldEntity, after: WorldEntity): boolean {
  return (
    resource !== undefined &&
    !isBuiltInKind(resource.kind) &&
    resource.quantity !== after.resource?.quantity
  );
}

// Kernel parents stop at an inventory root. Only visitor commands may change that subtree.
export function changesPossessions(
  things: Iterable<ThingChange>,
  before: ThingLookup,
  holdings: VisitorHoldings,
  judged: ReadonlySet<string>,
  /** Whether the act may change how many of a declared kind are in the hands, as a rule's turn may. */
  counts = false,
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
        (!counts && takesUnits(entity, updated)) ||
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
