import { ObserverIndex } from "./spatial/observer-index.js";
import type { WorldEntity } from "./world.js";

type Entities = readonly WorldEntity[];

/** What one id held in a list and holds in the list made from it; `undefined` for nothing. */
export interface EntityChange {
  readonly before: WorldEntity | undefined;
  readonly after: WorldEntity | undefined;
}
export type EntityChanges = ReadonlyMap<string, EntityChange>;

/** Lists known to stand in ascending id order with no id twice, so a lookup never walks them. */
const ordered = new WeakSet<Entities>();
const recorded = new WeakMap<
  Entities,
  { readonly from: Entities; readonly changes: EntityChanges }
>();

/** Where `id` stands in the list, or where it would. A list not yet put in order is walked. */
function locate(entities: Entities, id: string): { readonly at: number; readonly held: boolean } {
  let low = 0;
  for (let high = entities.length; low < high; ) {
    const middle = (low + high) >> 1;
    if (entities[middle]!.objectId < id) low = middle + 1;
    else high = middle;
  }
  if (entities[low]?.objectId === id) return { at: low, held: true };
  if (ordered.has(entities)) return { at: low, held: false };
  const at = entities.findIndex((entity) => entity.objectId === id);
  return at < 0 ? { at: low, held: false } : { at, held: true };
}

// package-export
export function findEntity(entities: Entities, id: string): WorldEntity | undefined {
  const { at, held } = locate(entities, id);
  return held ? entities[at] : undefined;
}

/**
 * The list with each named thing as given, put in its place when it is new and taken out when it is
 * `undefined`. What changed is remembered with the list, so a check of it reads nothing else.
 */
// package-export
export function withEntities(
  entities: Entities,
  next: Iterable<readonly [objectId: string, after: WorldEntity | undefined]>,
): Entities {
  const prior = recorded.get(entities);
  const changes = new Map(prior?.changes);
  const list = entities.slice();
  if (ordered.has(entities)) ordered.add(list);
  for (const [id, after] of next) {
    const { at, held } = locate(list, id);
    const before = held ? list[at] : undefined;
    if (before === after) continue;
    list.splice(at, held ? 1 : 0, ...(after === undefined ? [] : [after]));
    changes.set(id, { before: changes.has(id) ? changes.get(id)!.before : before, after });
  }
  recorded.set(list, { from: prior?.from ?? entities, changes });
  return list;
}

/** What changed between `from` and `entities`, when `withEntities` made the one from the other. */
export function changesFrom(from: Entities, entities: Entities): EntityChanges | undefined {
  if (from === entities) return new Map();
  const made = recorded.get(entities);
  return made?.from === from ? made.changes : undefined;
}

/** Which things of a list are found by what they name, for the checks a change to one sets off. */
interface References {
  readonly observers: ObserverIndex;
  /** The things standing in, or seeking, the thing with an id. */
  readonly naming: Map<string, Set<string>>;
  /** The things directly inside the thing with an id. */
  readonly inside: Map<string, Set<string>>;
  /** The things whose active movement leads through the portal with an id, crossed yet or not. */
  readonly crossing: Map<string, Set<string>>;
  /** The things an author gave a component id to; any other id is derived from the thing's own. */
  readonly component: Map<string, Set<string>>;
  /** The things that name a region: those that walk, dwell or are a portal. */
  readonly regional: Set<string>;
  /** The things by every name in them but their own id, kept from the first time it is asked for. */
  mention?: Map<string, Set<string>>;
}

/**
 * One list's references: held here, or one step of changes away from the list that holds them. So
 * the lists of one world's history share one set, and moving it costs what differs between them.
 */
interface Indexed {
  references?: References | undefined;
  toward?: { readonly next: Indexed; readonly changes: EntityChanges } | undefined;
}
const indexes = new WeakMap<Entities, Indexed>();

function put(into: Map<string, Set<string>>, name: string, id: string, joins: boolean): void {
  const ids = into.get(name);
  if (joins) {
    if (ids === undefined) into.set(name, new Set([id]));
    else ids.add(id);
  } else if (ids?.delete(id) && ids.size === 0) into.delete(name);
}

/** Files a thing under every name in it but its own id. */
function mention(
  into: Map<string, Set<string>>,
  { objectId, ...entity }: WorldEntity,
  joins: boolean,
): void {
  const file = (value: unknown): void => {
    if (typeof value === "string") put(into, value, objectId, joins);
    else if (value !== null && typeof value === "object")
      for (const one of Object.values(value)) file(one);
  };
  file(entity);
}

function place(references: References, entity: WorldEntity | undefined, joins: boolean): void {
  if (entity === undefined) return;

  if (references.mention !== undefined) mention(references.mention, entity, joins);
  const { objectId, locationId, selectedAction, authoredComponentIds } = entity;
  if (locationId !== undefined) put(references.naming, locationId, objectId, joins);
  const target = selectedAction?.targetObjectId;
  if (target !== undefined) put(references.naming, target, objectId, joins);
  const containerId = entity.containment?.containerId;
  if (containerId !== undefined) put(references.inside, containerId, objectId, joins);
  if (entity.movement?.status === "active")
    for (const { portalId } of entity.movement.portalSteps ?? [])
      put(references.crossing, portalId, objectId, joins);
  if (authoredComponentIds !== undefined)
    for (const id of Object.values(authoredComponentIds))
      put(references.component, id, objectId, joins);
  if (
    entity.movement !== undefined ||
    entity.settledDwells !== undefined ||
    entity.portal !== undefined
  ) {
    if (joins) references.regional.add(objectId);
    else references.regional.delete(objectId);
  }
}

/** The references of a whole list, read from every thing in it. */
function referencesIn(entities: Entities): References {
  const references: References = {
    observers: new ObserverIndex(),
    naming: new Map(),
    inside: new Map(),
    crossing: new Map(),
    component: new Map(),
    regional: new Set(),
  };
  for (const entity of entities) {
    place(references, entity, true);
    references.observers.update(undefined, entity);
  }
  return references;
}

/** Indexes a whole list that stands in id order, once. */
export function indexEntities(entities: Entities): void {
  ordered.add(entities);
  if (!indexes.has(entities)) indexes.set(entities, { references: referencesIn(entities) });
}

/** Brings the references of `from`, an indexed list, to the list `changes` made of it. */
export function indexChanged(from: Entities, entities: Entities, changes: EntityChanges): void {
  if (from === entities) return;
  ordered.add(entities);
  indexEntities(from);
  const next: Indexed = {};
  referencesOf(from);
  const base = indexes.get(from)!;
  move(base.references!, changes, "after");
  next.references = base.references;
  base.references = undefined;
  base.toward = { next, changes };
  indexes.set(entities, next);
}

function move(references: References, changes: EntityChanges, to: "before" | "after"): void {
  const from = to === "after" ? "before" : "after";
  for (const change of changes.values()) place(references, change[from], false);
  for (const change of changes.values()) {
    place(references, change[to], true);
    references.observers.update(change[from], change[to]);
  }
}

/**
 * The references of a list, brought back to it when a later one holds them. A list nobody indexed
 * is read whole, and its references are kept only when it stands in id order and can no longer change.
 */
function referencesOf(entities: Entities): References {
  if (!indexes.has(entities)) {
    const kept =
      Object.isFrozen(entities) &&
      (ordered.has(entities) ||
        entities.every(({ objectId }, at) => at === 0 || entities[at - 1]!.objectId < objectId));
    if (!kept) return referencesIn(entities);
    indexEntities(entities);
  }
  const steps: Indexed[] = [];
  let at = indexes.get(entities)!;
  while (at.toward !== undefined) {
    steps.push(at);
    at = at.toward.next;
  }
  for (const step of steps.reverse()) {
    const { next, changes } = step.toward!;
    move(next.references!, changes, "before");
    step.references = next.references;
    step.toward = undefined;
    next.references = undefined;
    next.toward = {
      next: step,
      changes: new Map(
        [...changes].map(([id, { before, after }]) => [id, { before: after, after: before }]),
      ),
    };
  }
  return indexes.get(entities)!.references!;
}

/** The ids of the things that stand in or seek `id`. */
export function entitiesNaming(entities: Entities, id: string): Iterable<string> {
  return referencesOf(entities).naming.get(id) ?? [];
}

/**
 * The ids of the things directly inside `id`. A list `withEntities` made and nobody indexed is
 * answered from the one it was made of and what changed.
 */
// package-export
export function entitiesInside(entities: Entities, id: string): Iterable<string> {
  const made = indexes.has(entities) ? undefined : recorded.get(entities);
  if (made === undefined) return referencesOf(entities).inside.get(id) ?? [];
  const inside = [...(referencesOf(made.from).inside.get(id) ?? [])].filter(
    (each) => !made.changes.has(each),
  );
  for (const [each, { after }] of made.changes)
    if (after?.containment?.containerId === id) inside.push(each);
  return inside;
}

/** The ids of the things whose active movement leads through the portal `id`, crossed yet or not. */
export function entitiesCrossing(entities: Entities, id: string): Iterable<string> {
  return referencesOf(entities).crossing.get(id) ?? [];
}

/** The ids of the things that name `id` anywhere in them. The first call reads the whole list. */
export function entitiesMentioning(entities: Entities, id: string): Iterable<string> {
  const references = referencesOf(entities);
  if (references.mention === undefined) {
    references.mention = new Map();
    for (const entity of entities) mention(references.mention, entity, true);
  }
  return references.mention.get(id) ?? [];
}

/** The ids of the things that name a region. */
export function regionalEntities(entities: Entities): Iterable<string> {
  return referencesOf(entities).regional;
}

/** The ids of the things an author gave the component id to. */
export function entitiesWithComponent(entities: Entities, componentId: string): Iterable<string> {
  return referencesOf(entities).component.get(componentId) ?? [];
}

/** Whether a thing stands in id order between its neighbours, which are all this reads. */
export function orderedAround(entities: Entities, id: string): boolean {
  const { at, held } = locate(entities, id);
  return (
    held &&
    (at === 0 || entities[at - 1]!.objectId < id) &&
    (at + 1 >= entities.length || id < entities[at + 1]!.objectId)
  );
}

/** Where a thing stands in the list, for the path a refusal names. */
export const entityIndex = (entities: Entities, id: string): number => locate(entities, id).at;

/** Conservative spatial candidates for a single event. Results are detached from the moving index. */
// package-export
export function observerCandidates(
  entities: Entities,
  request:
    | {
        readonly pose: Parameters<ObserverIndex["near"]>[0];
        readonly radius: bigint;
        readonly spaceId?: string;
      }
    | { readonly room: string; readonly first?: boolean }
    | { readonly shelters: string }
    | { readonly burning: true },
): readonly string[] {
  const index = referencesOf(entities).observers;
  if ("pose" in request) return index.near(request.pose, request.radius, request.spaceId);
  if ("burning" in request) return [...index.burning];
  if ("shelters" in request) return [...(index.shelters.get(request.shelters) ?? [])];
  const ids = index.rooms.get(request.room);
  if (!ids) return [];
  return request.first ? ids.slice(0, 1) : ids.slice();
}
