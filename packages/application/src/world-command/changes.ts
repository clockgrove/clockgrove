import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  carriedAlong,
  characterHolder,
  type Holder,
  hasCharacter,
  isBuiltInKind,
  isCharacter,
  type Lift,
  orderPlace,
  personaHolder,
  sameHolder,
  samePerson,
  type ThingWant,
  taskBodies,
  underWay,
  type VisitorBody,
  type WorldEntity,
  type WorldState,
  withContents,
} from "@clockgrove/domain";
import {
  ceilingOf,
  isEngineName,
  type LiveWorld,
  litFrom,
  type OrderFacts,
  type OutOfReach,
  type ThingLookup,
  visitorItemById,
  type WorldSemanticEvent,
  type WorldVisitors,
} from "@clockgrove/kernel";
import type { JournalExecuteRequest } from "../journal.js";
import type { LivePartition } from "../live-partition.js";
import { namedPlayers } from "../visitor/exclusion.js";
import type { VisitorHoldings } from "../visitor/mobility.js";
import type { InstalledVisitorPolicy } from "../visitor-command.js";
import type { LockedPartitionState } from "./types.js";

/** The ID a command gives a thing it makes, the field that says it, and whether only the engine may. */
export function namedByCommand({
  type,
  payload,
}: Pick<JournalExecuteRequest["command"], "type" | "payload">):
  | { readonly id: string; readonly path: string; readonly engine: boolean }
  | undefined {
  const { id, object } = (payload ?? {}) as { id?: unknown; object?: { objectId?: unknown } };
  if (type === "object.create")
    return typeof object?.objectId === "string"
      ? {
          id: object.objectId,
          path: "payload.object.objectId",
          engine: isEngineName(object.objectId),
        }
      : undefined;
  return (type === "world.entity.create" || type === "world.portal.create") &&
    typeof id === "string"
    ? { id, path: "payload.id", engine: isEngineName(id) }
    : undefined;
}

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
    if (event.type === "structure.damaged" && event.payload.damage) {
      // A structural fall, including its contents, is not a voluntary move.
      for (const { objectId } of event.payload.damage.revised) {
        gone.add(objectId);
        walkers.add(objectId);
      }
    } else if (event.type === "social.promise-kept" && event.payload.task) {
      const { entities } = before();
      for (const id of withContents(entities, taskBodies(event.payload, entities))) {
        gone.add(id);
        walkers.add(id);
      }
    } else if (
      event.type === "resident.took" ||
      event.type === "resident.dropped" ||
      event.type === "resident.gave"
    ) {
      gone.add(event.payload.objectId);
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
    } else if (event.type === "place.departed") {
      const { objectId, along = [], cargo } = event.payload;
      const bodies = new Set<string>([...(objectId ? [objectId] : []), ...along]);
      for (const entity of cargo.entities)
        if (bodies.has(entity.objectId) && isCharacter(entity)) walkers.add(entity.objectId);
      // A recall has already judged the entire returning subtree under the owner lock.
      if (event.payload.recall) {
        for (const entity of cargo.entities) gone.add(entity.objectId);
        continue;
      }
      // What a character holds goes with it, whoever handed it over. Nothing is sent out of the hands
      // of a player, or of a character who stays.
      const going = new Set<string>(cargo.entities.map(({ objectId: id }) => id));
      const taken = cargo.entities.filter(
        ({ heldBy }) =>
          heldBy !== undefined && !(heldBy.kind === "character" && going.has(heldBy.objectId)),
      );
      const kept = withContents(
        cargo.entities,
        taken.map(({ objectId: id }) => id),
      );
      for (const { objectId: id } of cargo.entities) if (!kept.has(id)) gone.add(id);
    } else if (
      event.type === "trade.settled" ||
      event.type === "delivery.acted" ||
      event.type === "delivery.given"
    ) {
      // What changed hands was judged as it was settled.
      const { changes, hands } =
        event.type === "delivery.acted"
          ? (event.payload.moves ?? { changes: [], hands: [] })
          : event.payload.moves;
      for (const { objectId } of hands) gone.add(objectId);
      for (const { payload } of changes)
        if ("fromObjectId" in payload) gone.add(payload.fromObjectId);
    } else if (event.type === "lift.carried") {
      // Whether the thing, its bearers and what they hold may go was judged of each of them.
      for (const id of withContents(before().entities, carriedAlong(event.payload))) {
        gone.add(id);
        walkers.add(id);
      }
    }
  }
  return { gone, walkers };
}

/** Whoever went to another place, each as in the room it goes to, for the ceilings to be asked of. */
export const departedPairs = (events: readonly WorldSemanticEvent[]): readonly ThingPair[] =>
  events.flatMap((event) =>
    event.type === "place.departed"
      ? event.payload.cargo.entities.map(
          (entity) => [entity, { ...entity, spaceId: event.payload.toSpaceId }] as const,
        )
      : [],
  );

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
  lifts: WorldState["lifts"] = [],
): { readonly outOfReach?: OutOfReach } {
  if (wants === undefined) return {};
  const carried = [
    ...(holdings?.possessions ?? []),
    // What several bear is in nobody's own hands, and no more at anyone else's.
    ...lifts.filter(({ up }) => up),
  ].map(({ objectId }) => objectId);
  const fixed = !policy?.mobility
    ? []
    : [...new Set(wants.map(({ thingId }) => thingId))].filter((id) => {
        const entity = thing(id);
        return (
          entity !== undefined &&
          visitorItemById(policy, id) !== undefined &&
          placementCeiling(policy, entity) === "anchored"
        );
      });
  return carried.length + fixed.length === 0 ? {} : { outOfReach: { carried, fixed } };
}

/** What a step reads beside the world for the orders under way; nothing in a world without any. */
export function orderFacts(
  world: Pick<WorldState, "orders" | "lifts" | "fastenings">,
  {
    holdings,
    visitorSenses,
    visitorListeners,
  }: Pick<LockedPartitionState, "holdings" | "visitorSenses" | "visitorListeners">,
  policy: InstalledVisitorPolicy["policy"] | undefined,
): { readonly orderFacts?: OrderFacts } {
  const { orders, lifts = [] } = world;
  const going = orders?.filter(underWay) ?? [];
  if (going.length === 0) return {};
  const possessions = holdings?.possessions ?? [];
  const up = lifts.filter((lift) => lift.up);
  const places = new Set(
    going.flatMap((order) => (order.stage === "out" ? orderPlace(order) : [])),
  );
  const dark = [...places].flatMap((spaceId) => {
    const lit = policy && litFrom(policy, spaceId, world);
    return lit === undefined ? [] : [{ spaceId, litFrom: lit }];
  });
  return {
    orderFacts: {
      // What several bear lies nowhere to be found, and is on the hands of each who bears it.
      carried: [...possessions, ...up].map(({ objectId }) => objectId),
      // Whoever has agreed to a lift is waited for, though it is not yet up.
      holding: [
        ...possessions.map(({ holder }) => holder),
        ...lifts.flatMap((lift) => lift.bearers),
      ].flatMap((holder) => (holder.kind === "character" ? [holder.objectId] : [])),
      ...(policy?.tiredness && { tiredness: policy.tiredness }),
      dark,
      burning: dark.length > 0 ? (visitorSenses?.burning ?? []) : [],
      present: (visitorListeners ?? []).map(({ personaId, spaceId }) => ({ personaId, spaceId })),
    },
  };
}

/** An unlisted non-object is outside the visitor placement rules. */
function placementCeiling(policy: InstalledVisitorPolicy["policy"], entity: WorldEntity) {
  return entity.containment?.kind === "object"
    ? ceilingOf(policy, entity.archetypeId)
    : ceilingOf(policy, entity.archetypeId, null);
}

export function exceedsMobilityCeiling(
  things: Iterable<ThingPair>,
  policy: InstalledVisitorPolicy["policy"],
  judged: ReadonlySet<string>,
) {
  if (!policy.mobility) return false;
  for (const [entity, updated] of things)
    if (
      !judged.has(entity.objectId) &&
      visitorItemById(policy, entity.objectId) !== undefined &&
      exceedsCeiling(entity, updated, policy)
    )
      return true;
  return false;
}

/**
 * Whether a character never steps from where it stands: the pack lists its kind as `anchored`. One of a
 * kind the pack does not list walks about its own room, whether or not it can hold things.
 */
export const keepsSpot = (policy: InstalledVisitorPolicy["policy"], character: WorldEntity) =>
  visitorItemById(policy, character.objectId) !== undefined &&
  ceilingOf(policy, character.archetypeId, null) === "anchored";

function exceedsCeiling(
  entity: WorldEntity,
  updated: WorldEntity,
  policy: InstalledVisitorPolicy["policy"],
): boolean {
  const ceiling = placementCeiling(policy, entity) ?? placementCeiling(policy, updated);
  if (ceiling === null) return false;
  if (updated.containment?.kind !== entity.containment?.kind) return true;
  if (entity.spaceId !== updated.spaceId) return ceiling !== "world";
  if (ceiling !== "anchored" || (hasCharacter(entity) && !keepsSpot(policy, entity))) return false;
  const { movement } = updated;
  return (
    // A walk is refused as it sets out: refused where it ends, it would stop the world's time for good.
    (movement !== undefined && movement.movementId !== entity.movement?.movementId) ||
    updated.containment?.containerId !== entity.containment?.containerId ||
    updated.pose.frameId !== entity.pose.frameId ||
    updated.pose.frameVersion !== entity.pose.frameVersion ||
    (entity.movement?.status !== "active" &&
      entity.pose.coordinates.some(
        (coordinate, index) => updated.pose.coordinates[index] !== coordinate,
      ))
  );
}

/** Whether a character's act reads the bodies, hands and rooms of people, as a visitor's does. */
export const actsAmongPeople = (type: string) =>
  [
    "character.go",
    "character.teach",
    "character.lift",
    "character.let-go",
    // What it takes by hand it must be able to carry, and may be handed.
    "delivery.act",
    "trade.accept",
    "shop.pay",
  ].includes(type);

type Acting = Pick<JournalExecuteRequest["command"], "type" | "payload">;

/** What an act does to a lift that others are in, when they are judged with whoever acts. */
function liftingAct({ type, payload }: Acting): "carry" | "ask" | "accept" | undefined {
  // A test of skill may cover going through a way.
  if (type === "visitor.try") return liftingAct({ type: (payload as Acting).type, payload: {} });
  if (type === "visitor.move" || type === "character.go") return "carry";
  if (type === "character.lift") return "ask";
  if (type !== "visitor.commons") return undefined;
  const { kind, help } = (payload as { action?: { kind?: unknown; help?: unknown } }).action ?? {};
  if (kind === "lift") return "ask";
  return kind === "accept" && help === "lift" ? "accept" : undefined;
}

/**
 * The visitors other than whoever acts whose roles `command` reads: every body of each persona that
 * goes along when what several bear is taken through a way, whoever of them leads, and of each that
 * agreed before to a lift which one more to agree sends up. A proposal reads the full electorate.
 */
export function visitorsJudged(
  command: Pick<JournalExecuteRequest["command"], "type" | "payload" | "attribution">,
  lifts: readonly Lift[] = [],
  visitors: Pick<WorldVisitors, "using" | "all">,
  gifts: WorldState["gifts"] = [],
  holds: WorldState["holdsFor"] = [],
): readonly VisitorBody[] {
  const { using } = visitors;
  const action = (
    command.payload as {
      action?: { kind?: unknown; personaId?: unknown; giftId?: unknown; holdId?: unknown };
    } | null
  )?.action;
  if (action?.kind === "exclude" && typeof action.personaId === "string")
    return namedPlayers(visitors, action.personaId).filter((body) => body.spaceId);
  // Snapshot current membership roles together under the same lock as the proposal.
  if (command.type === "visitor.commons" && action?.kind === "propose") return visitors.all();
  if (action?.kind === "accept-hold") {
    const hold = holds.find((h) => h.id === action.holdId);
    return hold
      ? using(hold.asker.personaId).filter(
          (b) => b.worldMembershipId === hold.asker.worldMembershipId,
        )
      : [];
  }
  if (action?.kind === "accept-gift") {
    const gift = gifts.find((g) => g.id === action.giftId);
    return gift
      ? using(gift.from.personaId).filter(
          (b) => b.worldMembershipId === gift.from.worldMembershipId,
        )
      : [];
  }
  const act = liftingAct(command);
  if (act === undefined || lifts.length === 0) return [];
  const { personaId, effectiveActorId } = command.attribution;
  const actor = command.type.startsWith("visitor.")
    ? personaId && personaHolder(personaId)
    : effectiveActorId && characterHolder(decodeOpaqueId(effectiveActorId, "ObjectId"));
  if (!actor) return [];
  const isActor = (one: Holder) => sameHolder(one, actor);
  return lifts
    .filter(({ up, people, bearers, asked }) =>
      act === "carry"
        ? up && bearers.some(isActor)
        : !up && bearers.length + 1 >= people && (act === "ask" ? bearers : asked).some(isActor),
    )
    .flatMap(({ bearers }) => bearers)
    .filter((one) => act === "carry" || !isActor(one))
    .flatMap((one) => (one.kind === "persona" ? using(one.personaId) : []))
    .filter(({ spaceId }) => spaceId !== null);
}

/** Those in play whose sealed orders the world's own command may settle, each by their own rights. */
export function roundPlayers(
  { type }: Pick<JournalExecuteRequest["command"], "type">,
  { games, visitors = [] }: Pick<WorldState, "games" | "visitors">,
): readonly VisitorBody[] {
  const waiting =
    type === "world.game-deadline" ? (games?.open.filter(({ turn }) => turn?.waits) ?? []) : [];
  return visitors.filter(
    (body) =>
      body.spaceId !== null &&
      waiting.some(({ turn }) => turn!.seats.some((one) => samePerson(one, body))),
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
    actsAmongPeople(type) ||
    type === "place.depart" ||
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
