import {
  decodeOpaqueId,
  type ObjectId,
  type SpaceId,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import type { WorldEntity, WorldState } from "@clockgrove/domain";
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

/** The listing's own work: records it visits and map or set lookups it makes. */
export interface ListingSteps {
  visited: number;
  lookups: number;
}
let counting: ListingSteps | undefined;
function step(visited: number, lookups: number) {
  if (!counting) return;
  counting.visited += visited;
  counting.lookups += lookups;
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
  let byPersona = known.get(visitor.senses);
  step(0, 2);
  if (!byPersona) {
    byPersona = new Map();
    for (const d of visitor.senses.discoveries) {
      step(1, 3);
      const set = byPersona.get(d.personaId) ?? new Set();
      set.add(d.objectId);
      byPersona.set(d.personaId, set);
    }
    known.set(visitor.senses, byPersona);
  }
  return byPersona.get(visitor.personaId) ?? new Set();
}

function discovered(visitor: VisitorObserver | undefined, id: string) {
  return visitor && discoveries(visitor).has(id);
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

export function burningSpaces(state: WorldState, senses: VisitorSenses) {
  const burning = new Set(senses.burning);
  return state.entities
    .filter((entity) => burning.has(entity.objectId) && exposed(entity))
    .map((entity) => entity.spaceId);
}

/** Rooms whose darkness each call judges against the flames burning at that moment. */
function lighting(policy: VisitorMap, state: WorldState, senses: VisitorSenses) {
  let flames: Set<string> | undefined;
  let lit: Set<string> | undefined;
  const burning = () => (flames ??= new Set(burningSpaces(state, senses)));
  return {
    burning,
    dark(spaceId: string) {
      if (!indexed(policy).spaces.get(spaceId)?.dark) return false;
      if (!lit) {
        lit = new Set(burning());
        step(policy.spaces.length, policy.spaces.length);
        for (const space of policy.spaces)
          if (burning().has(space.id)) for (const id of space.lights ?? []) lit.add(id);
      }
      return !lit.has(spaceId);
    },
  };
}

export function visitorDark(
  policy: VisitorMap,
  spaceId: string,
  state: WorldState | undefined,
  senses: VisitorSenses = emptyVisitorSenses,
) {
  if (!state) return !!indexed(policy).spaces.get(spaceId)?.dark;
  return lighting(policy, state, senses).dark(spaceId);
}

type Item = VisitorMap["entities"][number];
type Condition = NonNullable<VisitorMap["stateConditions"]>[number];

interface PolicyIndex {
  readonly byId: ReadonlyMap<string, Item>;
  readonly position: ReadonlyMap<Item, number>;
  readonly firstOfGroup: ReadonlyMap<string, number>;
  readonly spaces: ReadonlyMap<string, VisitorMap["spaces"][number]>;
  readonly found: ReadonlyMap<string, Condition>;
}
const indexes = new WeakMap<VisitorMap, PolicyIndex>();

function indexed(policy: VisitorMap): PolicyIndex {
  let index = indexes.get(policy);
  if (index) return index;
  const byId = new Map<string, Item>();
  const position = new Map<Item, number>();
  const firstOfGroup = new Map<string, number>();
  for (const [i, item] of policy.entities.entries()) {
    step(1, 3 + (item.group ? 1 : 0));
    if (!byId.has(item.id)) byId.set(item.id, item);
    if (!position.has(item)) position.set(item, i);
    if (item.group && !firstOfGroup.has(item.group)) firstOfGroup.set(item.group, i);
  }
  const spaces = new Map<string, VisitorMap["spaces"][number]>();
  for (const space of policy.spaces) {
    step(1, 2);
    if (!spaces.has(space.id)) spaces.set(space.id, space);
  }
  const found = new Map<string, Condition>();
  for (const row of policy.stateConditions ?? [])
    if (row.state === "found" && !found.has(row.entityId)) found.set(row.entityId, row);
  index = { byId, position, firstOfGroup, spaces, found };
  indexes.set(policy, index);
  return index;
}

/** The public handle a visitor names an item by. */
export function visitorHandle(policy: VisitorMap, item: Item) {
  return item.discoverBy || item.group
    ? `visitor-object-${indexed(policy).position.get(item) ?? -1}`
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
  const first = indexed(policy).firstOfGroup.get(name) ?? -1;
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
  if (item.group && lit) return groupView(policy, item.group);
  if (item.discoverBy && !discovered(visitor, item.id)) return;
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
) {
  const holders = new Map(current.possessions.map((p) => [p.objectId, p.holder]));
  const view = new Map<string, InView>();
  const contents = new Map<ObjectId, WorldEntity[]>();
  step(current.possessions.length, current.possessions.length);
  for (const entity of current.state.entities) {
    step(1, 1);
    if (!rooms.has(entity.spaceId) || (entity.lifecycle && entity.lifecycle.status !== "active"))
      continue;
    const holder = holders.get(entity.objectId);
    step(0, entity.containment?.containerId && !holder ? 3 : 2);
    const held = holder?.kind === "persona" && holder.personaId === personaId;
    if (holder && !held) continue;
    const parent = entity.containment?.containerId;
    if (!parent) view.set(entity.objectId, { entity, loose: true, held });
    else if (!holder) {
      const children = contents.get(parent) ?? [];
      children.push(entity);
      contents.set(parent, children);
    }
  }
  if (!contents.size) return view;
  const open = new Set(
    policy.mobility?.archetypes.filter((a) => a.container?.open).map((a) => a.id),
  );
  const { byId } = indexed(policy);
  // Map iteration also visits newly reached open containers. A cycle has no reachable root.
  step(policy.mobility?.archetypes.length ?? 0, 0);
  for (const { entity } of view.values()) {
    step(1, 2);
    if (!byId.has(entity.objectId) || !open.has(entity.archetypeId.split("@")[0]!)) continue;
    const children = contents.get(entity.objectId) ?? [];
    step(children.length, 1 + children.length);
    for (const child of children)
      if (child.spaceId === entity.spaceId)
        view.set(child.objectId, { entity: child, loose: false, held: false });
  }
  return view;
}

function enterable(policy: VisitorMap, spaceId: string) {
  const room = indexed(policy).spaces.get(spaceId);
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
): ReadonlyMap<string, InView> | undefined {
  if (!enterable(policy, spaceId)) return;
  return inView(policy, current, visitor?.personaId, new Set([spaceId]));
}

type Media = NonNullable<Item["media"]>;

/** Whether making a medium out takes light: photographs, films and `needsLight` recordings. */
export function mediumNeedsSight(media: Media) {
  return media.kind !== "recording" || media.needsLight === true;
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
  step(scope === "world" ? policy.spaces.length : 1, 0);
  const rooms = new Set(
    scope === "world"
      ? policy.spaces.filter((s) => s.denyEntry === undefined).map((s) => s.id)
      : enterable(policy, scope.room)
        ? [scope.room]
        : [],
  );
  const view = inView(policy, current, visitor.personaId, rooms);
  const light = lighting(policy, current.state, visitor.senses);
  const known = discoveries(visitor);
  const listed: { objectId: ObjectId; spaceId: SpaceId; kind: Media["kind"]; noticed: boolean }[] =
    [];
  for (const item of policy.entities) {
    step(1, item.media ? 1 : 0);
    const seen = item.media && view.get(item.id);
    if (!item.media || !seen) continue;
    const { objectId, spaceId } = seen.entity;
    step(0, 1 + (item.discoverBy ? 1 : 0));
    const dark = light.dark(spaceId);
    if (mediumNeedsSight(item.media) && dark) continue;
    // In the light a grouped thing is seen only as its group, as looking and reaching have it.
    if (item.group && !dark) continue;
    const noticed = !item.discoverBy || known.has(item.id);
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
  const item = indexed(policy).byId.get(objectId);
  if (!item) return;
  if (item.group && !visitorDark(policy, spaceId, state, visitor?.senses))
    return groupDenial(item.group);
  if (item.discoverBy && !discovered(visitor, objectId)) return unknown;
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
  for (const item of policy.entities) {
    const entity = local.get(item.id);
    if (!entity) continue;
    const view = visitorItem(policy, visitor, item, lit);
    if (!view) continue;
    if (item.group && lit) {
      const known = !item.discoverBy || discovered(visitor, item.id);
      if (
        target === view.name ||
        target === view.id ||
        (known && [item.name, item.id, visitorHandle(policy, item)].includes(target))
      )
        return groupDenial(item.group);
    } else if (target === view.id || target === view.name) matches.add(entity.objectId);
  }
  const [objectId] = matches;
  return matches.size === 1 && objectId ? ({ ok: true, objectId } as const) : unknown;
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
      indexed(policy).byId.get(rule.entityId)?.discoverBy !== action) ||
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
  for (const [index, item] of policy.entities.entries()) {
    if (!item.discoverBy || (lit && item.group)) continue;
    const entity = local.get(item.id);
    if (!entity || discovered(visitor, item.id)) continue;
    const rule = indexed(policy).found.get(item.id);
    const fact: Discovery = {
      kind: "discovered",
      personaId: visitor.personaId,
      objectId: entity.objectId,
    };
    candidates.push({ item, fact, rule, thing: `hidden-${index + 1}` });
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
    if (!policy.entities.find((item) => item.id === objectId)?.light)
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
