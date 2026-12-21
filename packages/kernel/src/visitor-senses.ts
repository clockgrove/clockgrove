import {
  decodeOpaqueId,
  type ObjectId,
  type SpaceId,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import type { WorldEntity, WorldState } from "@clockgrove/domain";
import type { MobilityState } from "./mobility.js";
import { reachesLight, standingSoundActive } from "./standing-sounds.js";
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

function discovered(visitor: VisitorObserver | undefined, id: string) {
  return visitor?.senses.discoveries.some(
    (d) => d.personaId === visitor.personaId && d.objectId === id,
  );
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

export function visitorDark(
  policy: VisitorMap,
  spaceId: string,
  state: WorldState | undefined,
  senses: VisitorSenses = emptyVisitorSenses,
) {
  if (!policy.spaces.find((s) => s.id === spaceId)?.dark) return false;
  return !state || !reachesLight(policy, spaceId, new Set(burningSpaces(state, senses)));
}

type Item = VisitorMap["entities"][number];

/** The public handle a visitor names an item by. */
export function visitorHandle(policy: VisitorMap, item: Item) {
  return item.discoverBy || item.group
    ? `visitor-object-${policy.entities.indexOf(item)}`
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
  const first = policy.entities.findIndex((e) => e.group === name);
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

function reachable(
  policy: VisitorMap,
  current: MobilityState,
  visitor: Here,
  includeContents = false,
) {
  const room = policy.spaces.find((space) => space.id === visitor.spaceId);
  if (!room || room.denyEntry !== undefined) return;
  const held = new Map(current.possessions.map((p) => [p.objectId, p.holder]));
  const local = new Map<string, WorldEntity>();
  const contents = new Map<ObjectId, WorldEntity[]>();
  for (const entity of current.state.entities) {
    if (
      entity.spaceId !== visitor.spaceId ||
      (entity.lifecycle && entity.lifecycle.status !== "active")
    )
      continue;
    const holder = held.get(entity.objectId);
    if (holder && (holder.kind !== "persona" || holder.personaId !== visitor.personaId)) continue;
    const parent = entity.containment?.containerId;
    if (!parent) local.set(entity.objectId, entity);
    else if (includeContents && !holder) {
      const children = contents.get(parent) ?? [];
      children.push(entity);
      contents.set(parent, children);
    }
  }
  if (!contents.size) return local;
  const open = new Set(
    policy.mobility?.archetypes.filter((a) => a.container?.open).map((a) => a.id),
  );
  const installed = new Set(policy.entities.map((item) => item.id));
  // Map iteration also visits newly reached open containers. A cycle has no reachable root.
  for (const entity of local.values()) {
    if (!installed.has(entity.objectId) || !open.has(entity.archetypeId.split("@")[0]!)) continue;
    for (const child of contents.get(entity.objectId) ?? []) local.set(child.objectId, child);
  }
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
  const item = policy.entities.find((e) => e.id === objectId);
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

type Condition = NonNullable<VisitorMap["stateConditions"]>[number];

export function visitorConditionDenial(
  policy: VisitorMap,
  state: WorldState,
  spaceId: SpaceId,
  senses: VisitorSenses = emptyVisitorSenses,
  rule: Condition,
  action: NonNullable<Condition["actions"]>[number],
) {
  if (
    (rule.actions && !rule.actions.includes(action)) ||
    (rule.state === "found" &&
      !rule.actions &&
      policy.entities.find((item) => item.id === rule.entityId)?.discoverBy !== action) ||
    (rule.dark !== undefined && visitorDark(policy, spaceId, state, senses) !== rule.dark) ||
    (rule.soundId !== undefined &&
      !standingSoundActive(policy, rule.soundId, state, new Set(burningSpaces(state, senses))))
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
    const rule = policy.stateConditions?.find(
      (row) => row.entityId === item.id && row.state === "found",
    );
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
    for (const { item, fact, rule } of applicable) {
      if (rule) {
        const denial = visitorConditionDenial(
          policy,
          current.state,
          spaceId,
          senses,
          rule,
          action.kind,
        );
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
