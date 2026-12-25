import {
  decodeOpaqueId,
  type ObjectId,
  type SpaceId,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import type { WorldEntity, WorldState } from "@clockgrove/domain";
import type { ThingLookup } from "./live-world/world-rows.js";
import type { MobilityState } from "./mobility.js";
import { standingSoundActive } from "./standing-sounds.js";
import type { VisitorMap, VisitorTransition } from "./visitors.js";

type Discovery = {
  readonly kind: "discovered";
  readonly personaId: WorldPersonaId;
  readonly objectId: ObjectId;
};
type Crossing = Extract<VisitorTransition, { kind: "moved" }> & {
  readonly personaId: WorldPersonaId;
};
export type VisitorSenseFact =
  | Discovery
  | Crossing
  | {
      readonly kind: "light-changed";
      readonly personaId: WorldPersonaId;
      readonly objectId: ObjectId;
      readonly burning: boolean;
    };

export interface VisitorSenses {
  readonly burning: readonly ObjectId[];
  readonly discoveries: readonly Discovery[];
  readonly crossings: readonly Crossing[];
  /**
   * Hidden things a visitor carried out of the room they were hidden in and that lie, or are
   * carried, outside it now. In the light each reads as an ordinary thing to everyone; in the dark
   * it stays hidden from those who have not found it. Only a shared game sets it.
   */
  readonly shown?: readonly ObjectId[];
}

export const emptyVisitorSenses: VisitorSenses = { burning: [], discoveries: [], crossings: [] };
export interface VisitorObserver {
  readonly personaId: WorldPersonaId;
  readonly senses: VisitorSenses;
}
type Here = VisitorObserver & {
  readonly spaceId: SpaceId;
  /**
   * Handles a world issued for things whose public handle is ambiguous or does not resolve. Each
   * resolves to exactly its thing while it is in reach, before any id or name is matched.
   */
  readonly issued?: ReadonlyMap<string, ObjectId>;
};

export function remembersPassage(
  visitor: VisitorObserver,
  from: SpaceId,
  to: string,
  exit: string,
  reverse?: string,
) {
  return visitor.senses.crossings.some(
    (c) =>
      c.personaId === visitor.personaId &&
      ((c.fromSpaceId === from && c.spaceId === to && c.exit === exit) ||
        (c.fromSpaceId === to && c.spaceId === from && c.exit === reverse)),
  );
}

/**
 * The listing's own work: `visited` counts each record a loop goes through, `lookups` each read
 * or write of a Map, Set or WeakMap. Both are counted where they happen.
 */
export interface ListingSteps {
  visited: number;
  lookups: number;
}
let counting: ListingSteps | undefined;
/** One record visited. */
function visit() {
  if (counting) counting.visited += 1;
}
/** One Map, Set or WeakMap read or write: `op(map.get(key))` passes the result through. */
function op<T>(value: T): T {
  if (counting) counting.lookups += 1;
  return value;
}

/** Runs `run`, counting the listing steps it takes. Tests measure growth with it, not the clock. */
export function countListingSteps<T>(run: () => T): { result: T; steps: ListingSteps } {
  const steps = { visited: 0, lookups: 0 };
  const outer = counting;
  counting = steps;
  try {
    return { result: run(), steps };
  } finally {
    counting = outer;
  }
}

const known = new WeakMap<VisitorSenses, Map<string, Set<string>>>();

/** The things this persona has discovered, grouped once per senses value. */
function discoveries(visitor: VisitorObserver): ReadonlySet<string> {
  let byPersona = op(known.get(visitor.senses));
  if (!byPersona) {
    byPersona = new Map();
    for (const d of visitor.senses.discoveries) {
      visit();
      const set = op(byPersona.get(d.personaId)) ?? new Set();
      op(set.add(d.objectId));
      op(byPersona.set(d.personaId, set));
    }
    op(known.set(visitor.senses, byPersona));
  }
  return op(byPersona.get(visitor.personaId)) ?? new Set();
}

function discovered(visitor: VisitorObserver | undefined, id: string) {
  return visitor && discoveries(visitor).has(id);
}

/** Whether a thing carried out of its hiding room reads to everyone as ordinary here: in the light. */
function shownLit(visitor: VisitorObserver | undefined, id: string, lit: boolean) {
  return lit && !!visitor?.senses.shown?.some((shown) => shown === id);
}

/** Whether a hidden thing is known to this visitor here: found, or shown and seen in the light. */
function seenHidden(visitor: VisitorObserver | undefined, id: string, lit: boolean) {
  return discovered(visitor, id) || shownLit(visitor, id, lit);
}

export function replayVisitorSense(senses: VisitorSenses, fact: VisitorSenseFact): VisitorSenses {
  const visitor = { senses, personaId: fact.personaId };
  switch (fact.kind) {
    case "moved":
      return remembersPassage(visitor, fact.fromSpaceId, fact.spaceId, fact.exit)
        ? senses
        : { ...senses, crossings: [...senses.crossings, fact] };
    case "discovered":
      return discovered(visitor, fact.objectId)
        ? senses
        : { ...senses, discoveries: [...senses.discoveries, fact] };
    case "light-changed": {
      if (senses.burning.includes(fact.objectId) === fact.burning) return senses;
      return {
        ...senses,
        burning: fact.burning
          ? [...senses.burning, fact.objectId]
          : senses.burning.filter((id) => id !== fact.objectId),
      };
    }
  }
}

function exposed(entity: WorldEntity) {
  return (
    !entity.containment?.containerId && (!entity.lifecycle || entity.lifecycle.status === "active")
  );
}

/** The spaces lit by what burns. Given a lookup, reads only the things that burn. */
export function burningSpaces(state: WorldState | ThingLookup, senses: VisitorSenses) {
  if (typeof state === "function")
    return senses.burning.flatMap((id) => {
      const entity = state(id);
      return entity !== undefined && exposed(entity) ? [entity.spaceId] : [];
    });
  const burning = new Set<string>();
  for (const id of senses.burning) {
    visit();
    op(burning.add(id));
  }
  const spaces: SpaceId[] = [];
  for (const entity of state.entities) {
    visit();
    if (op(burning.has(entity.objectId)) && exposed(entity)) spaces.push(entity.spaceId);
  }
  return spaces;
}

/** Rooms whose darkness each call judges against the flames burning at that moment. */
function lighting(policy: VisitorMap, state: WorldState, senses: VisitorSenses) {
  let flames: Set<string> | undefined;
  let lit: Set<string> | undefined;
  const burning = () => {
    if (flames) return flames;
    flames = new Set();
    for (const id of burningSpaces(state, senses)) {
      visit();
      op(flames.add(id));
    }
    return flames;
  };
  return {
    burning,
    dark(spaceId: string) {
      if (!op(indexedSpaces(policy).get(spaceId))?.dark) return false;
      if (!lit) {
        const flaming = burning();
        lit = new Set();
        for (const id of flaming) {
          visit();
          op(lit.add(id));
        }
        for (const space of policy.spaces) {
          visit();
          if (!op(flaming.has(space.id))) continue;
          for (const id of space.lights ?? []) {
            visit();
            op(lit.add(id));
          }
        }
      }
      return !op(lit.has(spaceId));
    },
  };
}

export function visitorDark(
  policy: VisitorMap,
  spaceId: string,
  state: WorldState | undefined,
  senses: VisitorSenses = emptyVisitorSenses,
) {
  if (!state) return !!op(indexedSpaces(policy).get(spaceId))?.dark;
  return lighting(policy, state, senses).dark(spaceId);
}

type Item = VisitorMap["entities"][number];
type Condition = NonNullable<VisitorMap["stateConditions"]>[number];

/** What the handle of a thing whose own id is not public starts with. */
const HANDLE = "visitor-object-";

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
  }
  /** Every item describing the thing `id`, in pack order. */
  itemsOf(id: string): readonly Item[] {
    const own = op(this.#items.get(id)) ?? [];
    const under = this.base?.itemsOf(id) ?? [];
    return under.length ? [...under, ...own] : own;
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
type Space = VisitorMap["spaces"][number];
/** The lists a map's items are in: the pack's own, then what visitors brought. */
type Items = Pick<VisitorMap, "entities" | "brought">;

// Each index is kept by the list it is built from, not by the map holding it: an act or a look makes
// new maps around a pack's lists (its facts, the rooms visitors built), and finds the indexes again.
const itemIndexes = new WeakMap<VisitorMap["entities"], ItemIndex>();
/** By the list of what was brought, each made over the index of the pack's own list. */
const broughtIndexes = new WeakMap<VisitorMap["entities"], ItemIndex>();
const spaceIndexes = new WeakMap<VisitorMap["spaces"], ReadonlyMap<string, Space>>();
const conditionIndexes = new WeakMap<
  readonly Condition[],
  ReadonlyMap<string, readonly Condition[]>
>();

function indexedItems({ entities, brought }: Items): ItemIndex {
  let index = op(itemIndexes.get(entities));
  if (!index) {
    index = new ItemIndex();
    for (const item of entities) index.add(item);
    op(itemIndexes.set(entities, index));
  }
  if (!brought?.length) return index;
  const known = op(broughtIndexes.get(brought));
  if (known?.base === index) return known;
  const over = new ItemIndex(index);
  for (const item of brought) over.add(item);
  op(broughtIndexes.set(brought, over));
  return over;
}

/**
 * Adds `item` to the end of `entities` and to its index, reading no other item. Only for a list its
 * caller owns, such as a private game's own copy of its pack: whoever holds the list sees the item.
 */
export function addVisitorItem(entities: Item[], item: Item): void {
  const index = indexedItems({ entities });
  entities.push(item);
  index.add(item);
}

function indexedSpaces({ spaces }: Pick<VisitorMap, "spaces">): ReadonlyMap<string, Space> {
  const index = op(spaceIndexes.get(spaces));
  if (index) return index;
  const built = new Map<string, Space>();
  for (const space of spaces) {
    visit();
    if (!op(built.has(space.id))) op(built.set(space.id, space));
  }
  op(spaceIndexes.set(spaces, built));
  return built;
}

/** The pack's conditions on the state of the thing `id`, in pack order, found through its index. */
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
function foundCondition(policy: VisitorMap, id: string): Condition | undefined {
  return visitorConditionsOf(policy, id).find((row) => {
    visit();
    return row.state === "found";
  });
}

/** The pack's first item describing the thing `id`, found through the pack's index. */
export function visitorItemById(policy: Items, id: string): Item | undefined {
  return indexedItems(policy).itemsOf(id)[0];
}

/**
 * The handle a world issues `item` when its public id does not resolve to it: its place in the pack's
 * list, numbered on while that is another thing's id or name.
 */
export function issuedVisitorHandle(policy: Items, item: Item): string {
  const index = indexedItems(policy);
  const handle = `${HANDLE}${index.position(item) ?? -1}`;
  let issued = handle;
  for (let n = 1; index.takes(issued); n++) issued = `${handle}-${n}`;
  return issued;
}

/** Whether the pack hides any thing until it is discovered, or shows any only as its group. */
export function hidesVisitorItems(policy: Items): boolean {
  return indexedItems(policy).hides;
}

/** Whether what visitors have sensed can matter: ordinary maps need no private history read. */
export function usesVisitorSenses(
  policy: Items & {
    readonly spaces: VisitorMap["spaces"];
    readonly standingSounds?: readonly unknown[];
  },
): boolean {
  if (policy.standingSounds?.length || policy.spaces.some((room) => room.dark)) return true;
  const { hides, lights } = indexedItems(policy);
  return hides || lights;
}

/**
 * The pack's items describing the things `ids`, in pack order: found through the pack's index, so
 * the work is the number of things, not of the pack's items.
 */
export function visitorItemsOf(policy: VisitorMap, ids: Iterable<string>): readonly Item[] {
  const index = indexedItems(policy);
  const items: Item[] = [];
  for (const id of ids) {
    visit();
    for (const item of index.itemsOf(id)) items.push(item);
  }
  return items.sort((left, right) => index.position(left)! - index.position(right)!);
}

/**
 * The pack's items within the visitor's reach that some medium names as its player, in pack order:
 * found among the things in reach, so the pack's players elsewhere are never tried.
 */
export function visitorPlayersInReach(
  policy: VisitorMap,
  current: MobilityState,
  visitor: Here,
): readonly Item[] {
  const index = indexedItems(policy);
  const near: string[] = [];
  for (const id of reachable(policy, current, visitor, true)?.keys() ?? []) {
    visit();
    if (index.isPlayer(id)) near.push(id);
  }
  return visitorItemsOf(policy, near);
}

/**
 * Builds what a look finds a pack's descriptions through: its spaces, its items by thing and in pack
 * order, its conditions by thing and the players its media name. `indexVisitorMap` calls it.
 */
export function indexVisitorDescriptions(policy: VisitorMap): void {
  indexedItems(policy);
  indexedSpaces(policy);
  visitorConditionsOf(policy, "");
}

/** The pack's space `id`, found through the pack's index. */
export function visitorSpace(
  policy: VisitorMap,
  id: string,
): VisitorMap["spaces"][number] | undefined {
  return op(indexedSpaces(policy).get(id));
}

/**
 * Who holds each possessed thing, by the thing's id. The owner of the possessions keeps it and
 * changes only the entries an act changed, so a look reads only the things in view.
 */
export type HolderLookup = ReadonlyMap<string, MobilityState["possessions"][number]["holder"]>;

const holderMaps = new WeakMap<
  readonly MobilityState["possessions"][number][],
  ReadonlyMap<string, MobilityState["possessions"][number]["holder"]>
>();

/**
 * Who holds each possessed thing, built once per possessions list (a read-only list: a change
 * makes a new one), so a look finds a thing's holder without walking every possession.
 */
function holdersOf(possessions: MobilityState["possessions"]): HolderLookup {
  let holders = op(holderMaps.get(possessions));
  if (holders) return holders;
  const built = new Map<string, MobilityState["possessions"][number]["holder"]>();
  for (const p of possessions) {
    visit();
    op(built.set(p.objectId, p.holder));
  }
  holders = built;
  op(holderMaps.set(possessions, holders));
  return holders;
}

/** The public handle a visitor names an item by. */
export function visitorHandle(policy: VisitorMap, item: Item) {
  return item.discoverBy || item.group
    ? `${HANDLE}${indexedItems(policy).position(item) ?? -1}`
    : item.id;
}

/** How a pack declared a name reads in a sentence; no keys when it declared nothing. */
export function nameReading(x: { readonly proper?: true; readonly article?: string }): {
  proper?: true;
  article?: string;
} {
  if (x.proper) return { proper: true };
  if (x.article !== undefined) return { article: x.article };
  return {};
}

function groupView(policy: VisitorMap, name: string) {
  // Always one of the pack's own: nothing brought is in a group.
  const first = indexedItems(policy).firstOfGroup(name) ?? -1;
  return {
    id: decodeOpaqueId(`visitor-group-${first}`, "ObjectId"),
    name,
    description: policy.entities[first]!.description,
  };
}

const groupDenial = (name: string) =>
  ({
    ok: false,
    code: "group",
    reason: `You cannot tell the ${name} apart in the light.`,
  }) as const;

export function visitorItem(
  policy: VisitorMap,
  visitor: VisitorObserver | undefined,
  item: Item,
  lit: boolean,
) {
  if (item.group && lit && !shownLit(visitor, item.id, lit)) return groupView(policy, item.group);
  if (item.discoverBy && !seenHidden(visitor, item.id, lit)) return;
  return {
    id: decodeOpaqueId(visitorHandle(policy, item), "ObjectId"),
    name: item.name,
    ...nameReading(item),
    description: item.description,
  };
}

/** A thing in view: `loose` when in no container, `held` when this visitor carries it. */
export interface InView {
  readonly entity: WorldEntity;
  readonly loose: boolean;
  readonly held: boolean;
}

/** What is in view across `rooms`, in one pass over the world's entities. */
function inView(
  policy: VisitorMap,
  current: MobilityState,
  personaId: WorldPersonaId | undefined,
  rooms: ReadonlySet<string>,
  lookup?: HolderLookup,
) {
  const holders = lookup ?? holdersOf(current.possessions);
  const view = new Map<string, InView>();
  const contents = new Map<ObjectId, WorldEntity[]>();
  for (const entity of current.state.entities) {
    visit();
    if (
      !op(rooms.has(entity.spaceId)) ||
      (entity.lifecycle && entity.lifecycle.status !== "active")
    )
      continue;
    const holder = op(holders.get(entity.objectId));
    const held = holder?.kind === "persona" && holder.personaId === personaId;
    if (holder && !held) continue;
    const parent = entity.containment?.containerId;
    if (!parent) op(view.set(entity.objectId, { entity, loose: true, held }));
    else if (!holder) {
      const children = op(contents.get(parent)) ?? [];
      children.push(entity);
      op(contents.set(parent, children));
    }
  }
  if (!contents.size) return view;
  const open = new Set<string>();
  for (const archetype of policy.mobility?.archetypes ?? []) {
    visit();
    if (archetype.container?.open) op(open.add(archetype.id));
  }
  // A fastening's lid says whether its container stands open, whatever its archetype says.
  const lids = policy.mobility?.lids?.length ? new Map<string, boolean>() : undefined;
  const containers = new Set<string>();
  if (lids) {
    for (const archetype of policy.mobility?.archetypes ?? []) {
      visit();
      if (archetype.container) op(containers.add(archetype.id));
    }
    for (const { objectId, open } of policy.mobility?.lids ?? []) {
      visit();
      op(lids.set(objectId, open));
    }
  }
  const index = indexedItems(policy);
  // Map iteration also visits newly reached open containers. A cycle has no reachable root.
  for (const { entity } of view.values()) {
    visit();
    const kind = entity.archetypeId.split("@")[0]!;
    const lid = lids && op(lids.get(entity.objectId));
    if (
      !index.itemsOf(entity.objectId).length ||
      !(lid === undefined ? op(open.has(kind)) : lid && op(containers.has(kind)))
    )
      continue;
    for (const child of op(contents.get(entity.objectId)) ?? []) {
      visit();
      if (child.spaceId === entity.spaceId)
        op(view.set(child.objectId, { entity: child, loose: false, held: false }));
    }
  }
  return view;
}

function enterable(policy: VisitorMap, spaceId: string) {
  const room = op(indexedSpaces(policy).get(spaceId));
  return room !== undefined && room.denyEntry === undefined;
}

/**
 * The one rule for what a visitor could perceive in a room: active things there not held by
 * someone else, loose or inside open installed containers at any depth. Darkness and discovery
 * are left to the caller. Undefined for an unknown or `denyEntry` room.
 */
export function visitorInView(
  policy: VisitorMap,
  current: MobilityState,
  visitor: { readonly personaId: WorldPersonaId } | undefined,
  spaceId: string,
  /** Who holds what, kept by the possessions' owner; without it, indexed from `possessions`. */
  holders?: HolderLookup,
): ReadonlyMap<string, InView> | undefined {
  if (!enterable(policy, spaceId)) return;
  const rooms = new Set<string>();
  op(rooms.add(spaceId));
  return inView(policy, current, visitor?.personaId, rooms, holders);
}

type Media = NonNullable<Item["media"]>;

/** Whether making a medium out takes light: what it says, else photographs and films do. */
export function mediumNeedsSight(media: Media) {
  return media.needsLight ?? media.kind !== "recording";
}

/** One room, or every room the visitor may enter. A room is wrapped, so no room id means the world. */
export type VisibleMediaScope = { readonly room: SpaceId } | "world";

/**
 * Media in view in one room, or in every room the visitor may enter, in pack order. Undiscovered
 * media are listed with `noticed: false`; sight media in a room dark for this visitor are not, nor
 * is a grouped medium in a lit room, which shows only as its group.
 */
export function visibleVisitorMedia(
  policy: VisitorMap,
  current: MobilityState,
  visitor: VisitorObserver,
  scope: VisibleMediaScope,
) {
  const rooms = new Set<string>();
  if (scope !== "world") {
    if (enterable(policy, scope.room)) op(rooms.add(scope.room));
  } else
    for (const space of policy.spaces) {
      visit();
      if (space.denyEntry === undefined) op(rooms.add(space.id));
    }
  const view = inView(policy, current, visitor.personaId, rooms);
  const light = lighting(policy, current.state, visitor.senses);
  const known = discoveries(visitor);
  const listed: { objectId: ObjectId; spaceId: SpaceId; kind: Media["kind"]; noticed: boolean }[] =
    [];
  const items = policy.brought ? [...policy.entities, ...policy.brought] : policy.entities;
  for (const item of items) {
    visit();
    const seen = item.media && op(view.get(item.id));
    if (!item.media || !seen) continue;
    const { objectId, spaceId } = seen.entity;
    const dark = light.dark(spaceId);
    if (mediumNeedsSight(item.media) && dark) continue;
    // In the light a grouped thing is seen only as its group, as looking and reaching have it,
    // unless it was carried out of its hiding room: then it reads as an ordinary thing.
    const shown = shownLit(visitor, item.id, !dark);
    if (item.group && !dark && !shown) continue;
    const noticed = !item.discoverBy || op(known.has(item.id)) || shown;
    listed.push({ objectId, spaceId, kind: item.media.kind, noticed });
  }
  return listed;
}

function reachable(
  policy: VisitorMap,
  current: MobilityState,
  visitor: Here,
  includeContents = false,
) {
  const view = visitorInView(policy, current, visitor, visitor.spaceId);
  if (!view) return;
  const local = new Map<string, WorldEntity>();
  for (const [id, { entity, loose }] of view) if (includeContents || loose) local.set(id, entity);
  return local;
}

const unknown = {
  ok: false,
  code: "unknown-target",
  reason: "Try listening or feeling around here.",
} as const;

/** Also enforce sensory restrictions on commands that already carry canonical IDs. */
export function visitorTargetDenial(
  policy: VisitorMap,
  state: WorldState,
  spaceId: SpaceId,
  objectId: ObjectId,
  visitor?: VisitorObserver,
) {
  const item = visitorItemById(policy, objectId);
  if (!item) return;
  const lit = !visitorDark(policy, spaceId, state, visitor?.senses);
  if (item.group && lit && !shownLit(visitor, objectId, lit)) return groupDenial(item.group);
  if (item.discoverBy && !seenHidden(visitor, objectId, lit)) return unknown;
  return;
}

/** Resolve public operands before applying the ordinary ownership and mobility checks. */
export function resolveVisitorTarget(
  policy: VisitorMap,
  current: MobilityState,
  visitor: Here,
  target: string,
) {
  const local = reachable(policy, current, visitor, true);
  if (!local) return unknown;
  const issued = visitor.issued?.get(target);
  if (issued !== undefined)
    return local.has(issued) ? ({ ok: true, objectId: issued } as const) : unknown;
  const lit = !visitorDark(policy, visitor.spaceId, current.state, visitor.senses);
  const matches = new Set<ObjectId>();
  for (const item of visitorItemsOf(policy, local.keys())) {
    const entity = local.get(item.id)!;
    const view = visitorItem(policy, visitor, item, lit);
    if (!view) continue;
    if (item.group && lit && !shownLit(visitor, item.id, lit)) {
      const named = !item.discoverBy || seenHidden(visitor, item.id, lit);
      if (
        target === view.name ||
        target === view.id ||
        (named && [item.name, item.id, visitorHandle(policy, item)].includes(target))
      )
        return groupDenial(item.group);
    } else if (target === view.id || target === view.name) matches.add(entity.objectId);
  }
  const [objectId] = matches;
  return matches.size === 1 && objectId ? ({ ok: true, objectId } as const) : unknown;
}

/**
 * The canonical id of the thing a visitor names to draw from it, or undefined when they know no such
 * thing. One shown to every visitor is also known by its own id from elsewhere, so a use of it is
 * refused as too far rather than as unknown.
 */
export function resolveVisitorSource(
  policy: VisitorMap,
  current: MobilityState,
  visitor: Here,
  operand: string,
): string | undefined {
  const resolved = resolveVisitorTarget(policy, current, visitor, operand);
  if (resolved.ok) return resolved.objectId;
  return visitorItemsOf(policy, [operand]).find((item) => !item.discoverBy && !item.group)?.id;
}

/**
 * Whom a visitor names to trade with or to ask for help: the canonical id of a grower they can tell
 * apart, by its public handle, or the operand itself when the pack's policy lists nothing by it (another
 * visitor, or a grower left out of the policy). Undefined for a grower they have not found or know only as one of a group.
 */
export function resolveVisitorParty(
  policy: VisitorMap,
  current: MobilityState,
  visitor: Here,
  operand: string,
): string | undefined {
  const known = resolveVisitorSource(policy, current, visitor, operand);
  if (known !== undefined) return known;
  if (operand.startsWith(HANDLE) || visitorItemsOf(policy, [operand]).length > 0) return undefined;
  return operand;
}

/** A thing's view when this visitor can tell it from every other in the light, else undefined. */
export function knownVisitorItem(
  policy: VisitorMap,
  visitor: VisitorObserver | undefined,
  item: Item,
) {
  const view = visitorItem(policy, visitor, item, true);
  return view?.id === visitorHandle(policy, item) ? view : undefined;
}

export function visitorConditionDenial(
  policy: VisitorMap,
  state: WorldState,
  spaceId: SpaceId,
  senses: VisitorSenses = emptyVisitorSenses,
  rule: Condition,
  action: NonNullable<Condition["actions"]>[number],
) {
  return conditionDenial(policy, state, spaceId, lighting(policy, state, senses), rule, action);
}

function conditionDenial(
  policy: VisitorMap,
  state: WorldState,
  spaceId: SpaceId,
  light: ReturnType<typeof lighting>,
  rule: Condition,
  action: NonNullable<Condition["actions"]>[number],
) {
  if (
    (rule.actions && !rule.actions.includes(action)) ||
    (rule.state === "found" &&
      !rule.actions &&
      visitorItemById(policy, rule.entityId)?.discoverBy !== action) ||
    (rule.dark !== undefined && light.dark(spaceId) !== rule.dark) ||
    (rule.soundId !== undefined &&
      !standingSoundActive(policy, rule.soundId, state, light.burning()))
  )
    return { ok: false, code: "state-condition", reason: rule.reason } as const;
  return undefined;
}

export function visitorDiscoveryCandidates(
  policy: VisitorMap,
  current: MobilityState,
  visitor: Here,
) {
  const local = reachable(policy, current, visitor);
  if (!local) return;
  const lit = !visitorDark(policy, visitor.spaceId, current.state, visitor.senses);
  const candidates: { item: Item; fact: Discovery; rule: Condition | undefined; thing: string }[] =
    [];
  for (const item of visitorItemsOf(policy, local.keys())) {
    if (!item.discoverBy || (lit && item.group) || discovered(visitor, item.id)) continue;
    const entity = local.get(item.id)!;
    const rule = foundCondition(policy, item.id);
    const fact: Discovery = {
      kind: "discovered",
      personaId: visitor.personaId,
      objectId: entity.objectId,
    };
    candidates.push({
      item,
      fact,
      rule,
      thing: `hidden-${indexedItems(policy).position(item)! + 1}`,
    });
  }
  return candidates;
}

type SensoryAction =
  | { readonly kind: "listen" | "touch" }
  | { readonly kind: "light" | "extinguish"; readonly target: string };

export function decideVisitorSense(
  policy: VisitorMap,
  current: MobilityState,
  visitor: Here,
  action: SensoryAction,
) {
  const { personaId, spaceId, senses } = visitor;
  const facts: VisitorSenseFact[] = [];
  const found: { id: ObjectId; name: string; proper?: true; article?: string }[] = [];
  if ("target" in action) {
    const resolved = resolveVisitorTarget(policy, current, visitor, action.target);
    if (!resolved.ok) return resolved;
    const { objectId } = resolved;
    if (
      current.state.entities.find((entity) => entity.objectId === objectId)?.containment
        ?.containerId
    )
      return unknown;
    if (!visitorItemById(policy, objectId)?.light)
      return { ok: false, code: "not-light", reason: "That is not a light source." } as const;
    const burning = action.kind === "light";
    if (senses.burning.includes(objectId) !== burning)
      facts.push({ kind: "light-changed", personaId, objectId, burning });
  } else {
    const candidates = visitorDiscoveryCandidates(policy, current, visitor);
    if (!candidates) return unknown;
    const applicable = candidates.filter(({ item, rule }) =>
      rule?.actions ? rule.actions.includes(action.kind) : item.discoverBy === action.kind,
    );
    if (!applicable.length) {
      const refusal = candidates.find(({ rule }) => rule)?.rule;
      if (refusal) return { ok: false, code: "state-condition", reason: refusal.reason } as const;
    }
    const light = lighting(policy, current.state, senses);
    for (const { item, fact, rule } of applicable) {
      if (rule) {
        const denial = conditionDenial(policy, current.state, spaceId, light, rule, action.kind);
        if (denial) return denial;
      }
      facts.push(fact);
      found.push({
        id: decodeOpaqueId(visitorHandle(policy, item), "ObjectId"),
        name: item.name,
        ...nameReading(item),
      });
    }
  }
  return { ok: true, facts, found } as const;
}
