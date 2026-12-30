import { decodeOpaqueId, type ObjectId } from "@clockgrove/contracts";
import type { WorldEntity } from "@clockgrove/domain";
import { sightInLight } from "./body-senses.js";
import { knownByFeel, seenHidden, shownLit, type VisitorObserver } from "./knowledge.js";
import type { VisitorMap } from "./map.js";
import { indexedSpaces } from "./rooms.js";
import { op, visit } from "./steps.js";

// package-export
export const ASH_DESCRIPTION = "It has burned to dry ash.";

export type Item = VisitorMap["entities"][number];
export type Condition = NonNullable<VisitorMap["stateConditions"]>[number];

/** What the handle of a thing whose own id is not public starts with. */
export const HANDLE = "visitor-object-";

/**
 * What a pack's items say, found without walking them. One made over another finds that one's items
 * too, before its own, and leaves it as it is.
 */
class ItemIndex {
  readonly #items = new Map<string, Item[]>();
  readonly #positions = new Map<Item, number>();
  readonly #firstOfGroup = new Map<string, number>();
  readonly #players = new Set<string>();
  /** The names that read as a handle does: another thing's handle must be none of them. */
  readonly #handleNames = new Set<string>();
  #size: number;
  #hides: boolean;
  #lights: boolean;
  readonly pursuers: Item[] = [];
  constructor(readonly base?: ItemIndex) {
    this.#size = base ? base.#size : 0;
    this.#hides = base ? base.#hides : false;
    this.#lights = base ? base.#lights : false;
  }
  /** Adds the list's next item. */
  add(item: Item): void {
    visit();
    const position = this.#size++;
    const items = op(this.#items.get(item.id));
    if (items) items.push(item);
    else op(this.#items.set(item.id, [item]));
    if (this.position(item) === undefined) op(this.#positions.set(item, position));
    if (item.name.startsWith(HANDLE)) op(this.#handleNames.add(item.name));
    if (item.group && this.firstOfGroup(item.group) === undefined)
      op(this.#firstOfGroup.set(item.group, position));
    if (item.media?.playerId !== undefined) op(this.#players.add(item.media.playerId));
    if (item.discoverBy || item.group) this.#hides = true;
    if (item.light) this.#lights = true;
    if (item.pursuitMs) this.pursuers.push(item);
  }
  /** Every item describing the thing `id`, in pack order. */
  itemsOf(id: string): readonly Item[] {
    const own = op(this.#items.get(id)) ?? [];
    const under = this.base?.itemsOf(id) ?? [];
    return under.length ? [...under, ...own] : own;
  }
  inPackOrder(ids: Iterable<string>): readonly Item[] {
    const items: Item[] = [];
    for (const id of ids) {
      visit();
      for (const item of this.itemsOf(id)) items.push(item);
    }
    return items.sort((left, right) => this.position(left)! - this.position(right)!);
  }
  position(item: Item): number | undefined {
    return this.base?.position(item) ?? op(this.#positions.get(item));
  }
  firstOfGroup(name: string): number | undefined {
    return this.base?.firstOfGroup(name) ?? op(this.#firstOfGroup.get(name));
  }
  /** Whether some medium names the thing `id` as its player. */
  isPlayer(id: string): boolean {
    return this.base?.isPlayer(id) || op(this.#players.has(id));
  }
  /** Whether some item has `handle`, which starts as handles do, as its id or its name. */
  takes(handle: string): boolean {
    return (
      this.base?.takes(handle) || op(this.#items.has(handle)) || op(this.#handleNames.has(handle))
    );
  }
  /** Whether any item is hidden until discovered, or shown only as its group. */
  get hides(): boolean {
    return this.#hides;
  }
  /** Whether any item gives light. */
  get lights(): boolean {
    return this.#lights;
  }
}
/** The lists a map's items are in: the pack's own, what visitors brought, then what acts made. */
type Items = Pick<VisitorMap, "entities" | "brought" | "heaps" | "handles">;

// Each index is kept by the list it is built from, not by the map holding it: an act or a look makes
// new maps around a pack's lists (its facts, the rooms visitors built), and finds the indexes again.
const itemIndexes = new WeakMap<VisitorMap["entities"], ItemIndex>();
/** By each further list, made over the index of the lists before it. */
const laterIndexes = new WeakMap<VisitorMap["entities"], ItemIndex>();
const conditionIndexes = new WeakMap<
  readonly Condition[],
  ReadonlyMap<string, readonly Condition[]>
>();

export function indexedItems({ entities, brought, heaps }: Items): ItemIndex {
  let index = op(itemIndexes.get(entities));
  if (!index) {
    index = new ItemIndex();
    for (const item of entities) index.add(item);
    op(itemIndexes.set(entities, index));
  }
  for (const later of [brought, heaps]) {
    if (!later?.length) continue;
    const known = op(laterIndexes.get(later));
    if (known?.base === index) {
      index = known;
      continue;
    }
    const over: ItemIndex = new ItemIndex(index);
    for (const item of later) over.add(item);
    op(laterIndexes.set(later, over));
    index = over;
  }
  return index;
}

/**
 * Adds `item` to the end of `entities` and to its index, reading no other item. Only for a list its
 * caller owns, such as a private game's own copy of its pack: whoever holds the list sees the item.
 */
// package-export
export function addVisitorItem(entities: Item[], item: Item): void {
  const index = indexedItems({ entities });
  entities.push(item);
  index.add(item);
}

/** The pack's conditions on the state of the thing `id`, in pack order, found through its index. */
// package-export
export function visitorConditionsOf(
  { stateConditions }: Pick<VisitorMap, "stateConditions">,
  id: string,
): readonly Condition[] {
  if (!stateConditions) return [];
  let index = op(conditionIndexes.get(stateConditions));
  if (!index) {
    const built = new Map<string, Condition[]>();
    for (const row of stateConditions) {
      visit();
      const rows = op(built.get(row.entityId));
      if (rows) rows.push(row);
      else op(built.set(row.entityId, [row]));
    }
    index = built;
    op(conditionIndexes.set(stateConditions, index));
  }
  return op(index.get(id)) ?? [];
}

/** The condition on finding the thing `id`, if the pack has one. */
export function foundCondition(policy: VisitorMap, id: string): Condition | undefined {
  return visitorConditionsOf(policy, id).find((row) => {
    visit();
    return row.state === "found";
  });
}

/** Only authored entities may follow a visitor. Look up the pack list once, even with brought items. */
// package-export
export function pursuersOf({ entities }: Items): readonly Item[] {
  return indexedItems({ entities }).pursuers;
}

/** The pack's first item describing the thing `id`, found through the pack's index. */
// package-export
export function visitorItemById(policy: Items, id: string): Item | undefined {
  return indexedItems(policy).itemsOf(id)[0];
}

/**
 * The handle a world issues `item` when its public id does not resolve to it: its place in the pack's
 * list, numbered on while that is another thing's id or name.
 */
// package-export
export function issuedVisitorHandle(policy: Items, item: Item): string {
  const index = indexedItems(policy);
  const handle = `${HANDLE}${index.position(item) ?? -1}`;
  let issued = handle;
  for (let n = 1; index.takes(issued); n++) issued = `${handle}-${n}`;
  return issued;
}

/** Whether the pack hides any thing until it is discovered, or shows any only as its group. */
// package-export
export function hidesVisitorItems(policy: Items): boolean {
  return indexedItems(policy).hides;
}

/** A living act must translate public operands even in a plain pack when a handle was issued. */
// package-export
export function usesVisitorHandles(policy: VisitorMap): boolean {
  return !!policy.handles || hidesVisitorItems(policy);
}

/** Whether this map declares visitor lights. */
// package-export
export function hasVisitorLights(policy: Items): boolean {
  return indexedItems(policy).lights;
}

/** Whether what visitors have sensed can matter: ordinary maps need no private history read. */
// package-export
export function usesVisitorSenses(
  policy: Items & {
    readonly spaces: VisitorMap["spaces"];
    readonly standingSounds?: readonly unknown[];
  },
): boolean {
  if (policy.standingSounds?.length || policy.spaces.some((room) => room.dark || room.darkWhen))
    return true;
  const { hides, lights } = indexedItems(policy);
  return hides || lights;
}

/**
 * The pack's items describing the things `ids`, in pack order: found through the pack's index, so
 * the work is the number of things, not of the pack's items.
 */
// package-export
export function visitorItemsOf(policy: VisitorMap, ids: Iterable<string>): readonly Item[] {
  return indexedItems(policy).inPackOrder(ids);
}

/**
 * Builds what a look finds a pack's descriptions through: its spaces, its items by thing and in pack
 * order, its conditions by thing and the players its media name. `indexVisitorMap` calls it.
 */
// package-export
export function indexVisitorDescriptions(policy: VisitorMap): void {
  indexedItems(policy);
  indexedSpaces(policy);
  visitorConditionsOf(policy, "");
}

/** The public handle a visitor names an item by. */
// package-export
export function visitorHandle(policy: VisitorMap, item: Item) {
  const handle = policy.handles?.get(item.id);
  if (handle) return handle;
  return item.discoverBy || item.group
    ? `${HANDLE}${indexedItems(policy).position(item) ?? -1}`
    : item.id;
}

/** How a pack declared a name reads in a sentence; no keys when it declared nothing. */
// package-export
export function nameReading(x: { readonly proper?: true; readonly article?: string }): {
  proper?: true;
  article?: string;
} {
  if (x.proper) return { proper: true };
  if (x.article !== undefined) return { article: x.article };
  return {};
}

function groupView(
  policy: VisitorMap,
  name: string,
): { id: ObjectId; name: string; description: string } & ReturnType<typeof nameReading> {
  // Always one of the pack's own: nothing brought is in a group.
  const first = indexedItems(policy).firstOfGroup(name) ?? -1;
  return {
    id: decodeOpaqueId(`visitor-group-${first}`, "ObjectId"),
    name,
    description: policy.entities[first]!.description,
  };
}

export const groupDenial = (name: string) =>
  ({
    ok: false,
    code: "group",
    reason: `You cannot tell ${name} apart in the light.`,
  }) as const;

/** A previously carried hidden thing lying out in the light has no hiding place. */
export function exposedFind(
  policy: VisitorMap,
  item: Item,
  entity: WorldEntity | undefined,
  lit: boolean,
) {
  return !!(
    item.discoverBy &&
    sightInLight(policy, lit).visible &&
    entity?.carriage?.last &&
    !entity.heldBy &&
    !entity.containment?.containerId
  );
}

// package-export
export function visitorItem(
  policy: VisitorMap,
  visitor: VisitorObserver | undefined,
  item: Item,
  lit: boolean,
  entity?: WorldEntity,
  carriedOpenly = false,
) {
  if (!(lit && carriedOpenly && item.discoverBy) && !exposedFind(policy, item, entity, lit)) {
    if (item.group && lit && !shownLit(visitor, item.id, lit)) return groupView(policy, item.group);
    if (item.discoverBy && !seenHidden(visitor, item.id, lit)) return;
  }
  return {
    id: decodeOpaqueId(visitorHandle(policy, item), "ObjectId"),
    name: item.name,
    ...nameReading(item),
    description: item.description,
  };
}

/** A thing's view when this visitor can tell it from every other in the light, else undefined. */
// package-export
export function knownVisitorItem(
  policy: VisitorMap,
  visitor: VisitorObserver | undefined,
  item: Item,
) {
  const view = visitorItem(policy, visitor, item, true);
  return view?.id === visitorHandle(policy, item) ? view : undefined;
}

/** A public operand the observer can distinguish, including a load they are asked to lift. */
// package-export
export function identifiableItem(
  policy: VisitorMap,
  visitor: VisitorObserver | undefined,
  objectId: string,
  lit: boolean,
  held = false,
  entity?: WorldEntity,
) {
  const item = visitorItemById(policy, objectId);
  const view = item && visitorItem(policy, visitor, item, lit, entity);
  // In the light a group hides which of its things is which; in the dark only what is carried or
  // found by touch or ear can be named.
  return item &&
    view?.id === visitorHandle(policy, item) &&
    (lit || held || knownByFeel(visitor, item))
    ? { ...view, item }
    : undefined;
}
