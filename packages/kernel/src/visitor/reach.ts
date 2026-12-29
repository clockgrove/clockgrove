import type { ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import { findEntity, isBorne, type WorldEntity, type WorldState } from "@clockgrove/domain";
import { standingSoundActive } from "../standing-sounds.js";
import { screenedByCover } from "../world/pursuit.js";
import { visitorBodySenses } from "./body-senses.js";
import { describeHold, thingFasteningHold, withFastenings } from "./fastenings.js";
import {
  type Discovery,
  discovered,
  discoveries,
  emptyVisitorSenses,
  seenHidden,
  shownLit,
  type VisitorObserver,
  type VisitorSenses,
} from "./knowledge.js";
import { lighting, visitorDark, visitorRoomSight } from "./light.js";
import type { VisitorMap } from "./map.js";
import { containerOpen, type MobilityState } from "./possessions.js";
import { enterable } from "./rooms.js";
import { op, visit } from "./steps.js";
import {
  type Condition,
  exposedFind,
  foundCondition,
  groupDenial,
  HANDLE,
  hidesVisitorItems,
  type Item,
  indexedItems,
  knownVisitorItem,
  visitorHandle,
  visitorItem,
  visitorItemById,
  visitorItemsOf,
} from "./things.js";

export type Here = VisitorObserver & {
  readonly spaceId: SpaceId;
  /**
   * Handles a world issued for things whose public handle is ambiguous or does not resolve. Each
   * resolves to exactly its thing while it is in reach, before any id or name is matched.
   */
  readonly issued?: ReadonlyMap<string, ObjectId>;
};

/**
 * The pack's items within the visitor's reach that some medium names as its player, in pack order:
 * found among the things in reach, so the pack's players elsewhere are never tried.
 */
// package-export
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
 * Who holds each possessed thing, by the thing's id. The owner of the possessions keeps it and
 * changes only the entries an act changed, so a look reads only the things in view.
 */
// package-export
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

/** A thing in view: `loose` when in no container, `held` when this visitor carries it. */
// package-export
export interface InView {
  readonly entity: WorldEntity;
  readonly loose: boolean;
  readonly held: boolean;
  readonly carriedOpenly?: true;
}

/** What is in view across `rooms`, in one pass over the world's entities. */
function inView(
  policy: VisitorMap,
  current: MobilityState,
  personaId: WorldPersonaId | undefined,
  rooms: ReadonlySet<string>,
  lookup?: HolderLookup,
  observer?: VisitorObserver,
  showCarried = false,
) {
  policy = withFastenings(policy, current.state);
  const holders = lookup ?? holdersOf(current.possessions);
  const view = new Map<string, InView>();
  const visiblePeople = new Set<string>();
  if (showCarried) {
    for (const body of current.state.visitors ?? []) {
      if (
        body.spaceId &&
        rooms.has(body.spaceId) &&
        !body.steppedOut &&
        !screenedByCover(current.state, body.spaceId, body.coverId)
      )
        visiblePeople.add(body.personaId);
    }
  }
  const residents = new Map<string, WorldEntity[]>();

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
    if (holder && !held) {
      if (!showCarried) continue;
      if (holder.kind === "character") {
        const goods = residents.get(holder.objectId) ?? [];
        goods.push(entity);
        residents.set(holder.objectId, goods);
        continue;
      }
      if (!visiblePeople.has(holder.personaId)) continue;
      view.set(entity.objectId, { entity, loose: true, held: false, carriedOpenly: true });
      continue;
    }
    const parent = entity.containment?.containerId;
    if (!parent) op(view.set(entity.objectId, { entity, loose: true, held }));
    else if (!holder) {
      const children = op(contents.get(parent)) ?? [];
      children.push(entity);
      op(contents.set(parent, children));
    }
  }
  for (const [id, goods] of residents) {
    const resident = view.get(id);
    const item = visitorItemById(policy, id);
    if (!resident?.loose || !item || !visitorItem(policy, observer, item, true, resident.entity))
      continue;
    for (const entity of goods)
      if (entity.spaceId === resident.entity.spaceId)
        view.set(entity.objectId, { entity, loose: true, held: false, carriedOpenly: true });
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
  const light =
    observer && contents.size ? lighting(policy, current.state, observer.senses) : undefined;
  // Map iteration also visits newly reached open containers. A cycle has no reachable root.
  for (const { entity, carriedOpenly } of view.values()) {
    visit();
    const kind = entity.archetypeId.split("@")[0]!;
    const lid = lids && op(lids.get(entity.objectId));
    if (
      !index.itemsOf(entity.objectId).length ||
      !(lid === undefined ? op(open.has(kind)) : lid && op(containers.has(kind)))
    )
      continue;
    // Never expand a container the observer has yet to find, even for an issued child handle.
    if (!carriedOpenly && light && contents.has(entity.objectId)) {
      const item = index.itemsOf(entity.objectId)[0];
      if (item?.discoverBy) {
        const lit = !light.dark(entity.spaceId);
        if (!seenHidden(observer, item.id, lit) && !exposedFind(policy, item, entity, lit))
          continue;
      }
    }
    for (const child of op(contents.get(entity.objectId)) ?? []) {
      visit();
      if (child.spaceId === entity.spaceId)
        op(
          view.set(child.objectId, {
            entity: child,
            loose: false,
            held: false,
            ...(carriedOpenly && { carriedOpenly }),
          }),
        );
    }
  }
  return view;
}

/**
 * The one rule for what a visitor could perceive in a room: active things there not held by
 * someone else, loose or inside open installed containers at any depth. With senses, an undiscovered container hides its entire subtree.
 * The caller checks visibility of each remaining item. Undefined for an unknown or `denyEntry` room.
 */
// package-export
export function visitorInView(
  policy: VisitorMap,
  current: MobilityState,
  visitor: { readonly personaId: WorldPersonaId; readonly senses?: VisitorSenses } | undefined,
  spaceId: string,
  /** Who holds what, kept by the possessions' owner; without it, indexed from `possessions`. */
  holders?: HolderLookup,
  showCarried = false,
): ReadonlyMap<string, InView> | undefined {
  if (!enterable(policy, spaceId)) return;
  const rooms = new Set<string>();
  op(rooms.add(spaceId));
  return inView(
    policy,
    current,
    visitor?.personaId,
    rooms,
    holders,
    visitor?.senses && { personaId: visitor.personaId, senses: visitor.senses },
    showCarried,
  );
}

/** A hold may be felt even when its other end cannot be identified. */
export function holdView(
  policy: VisitorMap,
  current: MobilityState,
  here: { spaceId: SpaceId; personaId: WorldPersonaId; senses?: VisitorSenses | undefined },
) {
  const { state } = current;
  const observer = { personaId: here.personaId, senses: here.senses ?? emptyVisitorSenses };
  const senses = visitorBodySenses(policy);
  const sight = visitorRoomSight(policy, here.spaceId, state, here.senses).visible;
  let view: ReturnType<typeof visitorInView>;
  const local = () => (view ??= visitorInView(policy, current, observer, here.spaceId));
  function name(id: string) {
    const item = sight && local()?.has(id) && visitorItemById(policy, id);
    return (item && knownVisitorItem(policy, observer, item)?.name) || "something";
  }
  function barWords(id: string) {
    const bar = state.fastenings?.bars?.find((b) => b.targetId === id);
    return bar ? `It is barred by ${name(bar.objectId)}. Move the bar first.` : "";
  }
  function shut(id: string) {
    const hold = thingFasteningHold(policy.fastenings ?? [], state.fastenings ?? {}, id, state);
    const bar = barWords(id);
    if (!bar && (hold?.condition !== "fastened" || hold.fastening.to)) return "";
    if (!sight && !senses.includes("touch")) return "Something holds it shut.";
    const words = hold?.condition === "fastened" ? describeHold(hold, "it", name).trim() : "";
    return [words, bar].filter(Boolean).join(" ");
  }
  function openFirst(id: string) {
    const subject = name(id);
    return [`Open ${subject} first.`, subject !== "something" && shut(id)]
      .filter(Boolean)
      .join(" ");
  }
  function tie(t: { objectId: string; to: string }, from: string) {
    if (!sight && !senses.includes("touch")) return "Something holds it fast.";
    const hold = thingFasteningHold(
      policy.fastenings ?? [],
      state.fastenings ?? {},
      t.objectId,
      state,
    );
    const other = from === t.to ? t.objectId : t.to;
    return describeHold(hold, "it", () => name(other)).trim() || `It is tied to ${name(other)}.`;
  }
  return { name, shut, openFirst, tie, barWords };
}

/** The outermost thing `id` is in, or itself. */
export function outermostOf(entities: ReadonlyMap<string, WorldEntity>, id: string): string {
  const seen = new Set<string>();
  let at = id;
  while (!seen.has(at)) {
    seen.add(at);
    at = entities.get(at)?.containment?.containerId ?? at;
  }
  return at;
}

/** A tie can reach into a container only while the whole load rests in the room. */
export function restsInRoom(
  state: WorldState,
  entities: ReadonlyMap<string, WorldEntity>,
  held: HolderLookup,
  id: string,
) {
  const root = entities.get(outermostOf(entities, id));
  return (
    !!root &&
    !held.has(root.objectId) &&
    !root.heldBy &&
    root.movement?.status !== "active" &&
    !isBorne(state, root.objectId)
  );
}

/** Start at the outermost container so an inner one cannot give away its name. */
export function closedAround(
  policy: VisitorMap,
  current: MobilityState,
  here: { spaceId: SpaceId; personaId: WorldPersonaId; senses?: VisitorSenses | undefined },
  id: string,
) {
  const { state } = current;
  const thing = state.entities.find((e) => e.objectId === id);
  if (thing?.spaceId !== here.spaceId || !thing.containment?.containerId) return;
  const entities = new Map(state.entities.map((e) => [e.objectId, e]));
  const seen = new Set<string>();
  const mobility = withFastenings(policy, state).mobility;
  let parent: WorldEntity | undefined = thing;
  let closed: string | undefined;
  while (parent?.containment?.containerId) {
    const next: ObjectId = parent.containment.containerId;
    if (seen.has(next)) return;
    seen.add(next);
    parent = entities.get(next);
    if (!parent || parent.spaceId !== here.spaceId) return;
    if (!containerOpen(mobility, parent)) closed = next;
  }
  return closed && holdView(policy, current, here).openFirst(closed);
}

type Media = NonNullable<Item["media"]>;

/** Whether making a medium out takes light: what it says, else photographs and films do. */
// package-export
export function mediumNeedsSight(media: Media) {
  return media.needsLight ?? media.kind !== "recording";
}

/** One room, or every room the visitor may enter. A room is wrapped, so no room id means the world. */
// package-export
export type VisibleMediaScope = { readonly room: SpaceId } | "world";

/**
 * Media in view in one room, or in every room the visitor may enter, in pack order. Undiscovered
 * media are listed with `noticed: false`; sight media in a room dark for this visitor are not, nor
 * is a grouped medium in a lit room, which shows only as its group.
 */
// package-export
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
  const view = inView(policy, current, visitor.personaId, rooms, undefined, visitor);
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
    const shown =
      shownLit(visitor, item.id, !dark) || exposedFind(policy, item, seen.entity, !dark);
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

/** Both ends must be reachable through open lids and out of anyone's hands. */
export function tieReach(policy: VisitorMap, current: MobilityState, visitor: Here) {
  let local: ReturnType<typeof reachable>;
  return (id: string) => {
    local ??= reachable(policy, current, visitor, true);
    return !!local && restsInRoom(current.state, local, holdersOf(current.possessions), id);
  };
}

export const unknown = {
  ok: false,
  code: "unknown-target",
  reason: "Try listening or feeling around here.",
} as const;

/** Canonical operands and distant sources can bypass the local view traversal. */
function hiddenWithin(
  policy: VisitorMap,
  state: WorldState,
  id: string,
  visitor: VisitorObserver | undefined,
  lit: boolean,
) {
  if (!hidesVisitorItems(policy)) return false;
  let parent = findEntity(state.entities, id)?.containment?.containerId;
  if (!parent) return false;
  const seen = new Set<string>();
  while (parent) {
    if (seen.has(parent)) return true;
    seen.add(parent);
    const item = visitorItemById(policy, parent);
    const container = findEntity(state.entities, parent);
    if (
      item?.discoverBy &&
      !seenHidden(visitor, parent, lit) &&
      !exposedFind(policy, item, container, lit)
    )
      return true;
    parent = container?.containment?.containerId;
  }
  return false;
}

/** Also enforce sensory restrictions on commands that already carry canonical IDs. */
// package-export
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
  if (hiddenWithin(policy, state, objectId, visitor, lit)) return unknown;
  if (item.discoverBy && exposedFind(policy, item, findEntity(state.entities, objectId), lit))
    return;
  if (item.group && lit && !shownLit(visitor, objectId, lit)) return groupDenial(item.group);
  if (item.discoverBy && !seenHidden(visitor, objectId, lit)) return unknown;
  return;
}

/** Resolve public operands before applying the ordinary ownership and mobility checks. */
// package-export
export function resolveVisitorTarget(
  policy: VisitorMap,
  current: MobilityState,
  visitor: Here,
  target: string,
) {
  const local = reachable(policy, current, visitor, true);
  if (!local) return unknown;
  const issued = visitor.issued?.get(target);
  if (issued !== undefined) {
    if (local.has(issued)) return { ok: true, objectId: issued } as const;
    const reason = closedAround(policy, current, visitor, issued);
    return reason ? ({ ...unknown, reason } as const) : unknown;
  }
  const lit = !visitorDark(policy, visitor.spaceId, current.state, visitor.senses);
  const matches = new Set<ObjectId>();
  for (const item of visitorItemsOf(policy, local.keys())) {
    const entity = local.get(item.id)!;
    const view = visitorItem(policy, visitor, item, lit, entity);
    if (!view) continue;
    if (item.group && view.id !== visitorHandle(policy, item)) {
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
  if (matches.size === 1 && objectId) return { ok: true, objectId } as const;
  if (!matches.size && visitor.senses.discoveries.length) {
    const known = discoveries(visitor);
    if (!known.size) return unknown;
    const enclosed = current.state.entities.filter(
      (e) => e.spaceId === visitor.spaceId && e.containment?.containerId && known.has(e.objectId),
    );
    for (const item of visitorItemsOf(
      policy,
      enclosed.map((e) => e.objectId),
    )) {
      const view = visitorItem(policy, visitor, item, lit);
      if (
        view &&
        view.id === visitorHandle(policy, item) &&
        (target === view.id || target === view.name)
      )
        matches.add(item.id as ObjectId);
    }
    const [inside] = matches;
    if (matches.size === 1 && inside) {
      const reason = closedAround(policy, current, visitor, inside);
      if (reason) return { ...unknown, reason } as const;
    }
  }
  return unknown;
}

/**
 * The canonical id of the thing a visitor names to draw from it, or undefined when they know no such
 * thing. One shown to every visitor is also known by its own id from elsewhere, so a use of it is
 * refused as too far rather than as unknown.
 */
// package-export
export function resolveVisitorSource(
  policy: VisitorMap,
  current: MobilityState,
  visitor: Here,
  operand: string,
): string | undefined {
  const resolved = resolveVisitorTarget(policy, current, visitor, operand);
  if (resolved.ok) return resolved.objectId;
  const item = visitorItemsOf(policy, [operand]).find((item) => !item.discoverBy && !item.group);
  if (
    !item ||
    hiddenWithin(
      policy,
      current.state,
      item.id,
      visitor,
      !visitorDark(policy, visitor.spaceId, current.state, visitor.senses),
    )
  )
    return;
  return item.id;
}

/**
 * Whom a visitor names to trade with or to ask for help: the canonical id of a grower they can tell
 * apart, by its public handle, or the operand itself when the pack's policy lists nothing by it (another
 * visitor, or a grower left out of the policy). Undefined for a grower they have not found or know only as one of a group.
 */
// package-export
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

/** Pickup and tearing have implicit actions. */
type ConditionedAct = NonNullable<Condition["actions"]>[number] | "tear" | "pickup";

// package-export
export function visitorConditionDenial(
  policy: VisitorMap,
  state: WorldState,
  spaceId: SpaceId,
  senses: VisitorSenses = emptyVisitorSenses,
  rule: Condition,
  action: ConditionedAct,
) {
  return conditionDenial(policy, state, spaceId, lighting(policy, state, senses), rule, action);
}

export function conditionDenial(
  policy: VisitorMap,
  state: WorldState,
  spaceId: SpaceId,
  light: ReturnType<typeof lighting>,
  rule: Condition,
  action: ConditionedAct,
) {
  if (
    (rule.actions && !rule.actions.some((allowed) => allowed === action)) ||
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

// package-export
export function visitorDiscoveryCandidates(
  policy: VisitorMap,
  current: MobilityState,
  visitor: Here,
) {
  const local = reachable(policy, current, visitor);
  if (!local) return;
  const { visible } = visitorRoomSight(policy, visitor.spaceId, current.state, visitor.senses);
  const candidates: { item: Item; fact: Discovery; rule: Condition | undefined; thing: string }[] =
    [];
  for (const item of visitorItemsOf(policy, local.keys())) {
    if (!item.discoverBy || (visible && item.group) || discovered(visitor, item.id)) continue;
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
