import type { ObjectId, SpaceId, SpatialFrameId, WorldPersonaId } from "@clockgrove/contracts";
import { validateWorldState, type WorldEntity, type WorldState } from "@clockgrove/domain";
import { type VisitorSenses, visitorTargetDenial } from "./visitor-senses.js";
import type { VisitorMap } from "./visitors.js";

type Holder =
  | { readonly kind: "persona"; readonly personaId: WorldPersonaId }
  | { readonly kind: "character"; readonly objectId: ObjectId };

/** Only inventory roots have a holder. Descendants retain their physical parent. */
export interface Possession {
  readonly objectId: ObjectId;
  readonly holder: Holder;
}

/** The caller resolves the route, frame and recipient presence in this timeline. */
export type MobilityAction =
  | { readonly kind: "pickup"; readonly objectId: ObjectId }
  | { readonly kind: "drop"; readonly objectId: ObjectId }
  | {
      readonly kind: "placeInContainer" | "removeFromContainer";
      readonly objectId: ObjectId;
      readonly containerId: ObjectId;
    }
  | { readonly kind: "give"; readonly objectId: ObjectId; readonly recipient: Holder }
  | { readonly kind: "crossSpace"; readonly spaceId: SpaceId; readonly frameId: SpatialFrameId };

type Rule = MobilityAction["kind"] | "moveWithinSpace";
interface Binding {
  readonly policyId: string;
  readonly policyVersion: string;
  readonly scopeType: "world" | "space" | "role" | "persona" | "archetype" | "object";
  readonly scopeId: string;
  readonly rules: Readonly<Partial<Record<Rule, "inherit" | "allow" | "deny">>>;
}

/** Structural subset of the installed visitor policy. */
export interface VisitorMobility {
  readonly bindings: readonly Binding[];
  readonly archetypes: readonly {
    readonly id: string;
    readonly mobility: "anchored" | "space" | "world";
    readonly container?: { readonly open: boolean };
  }[];
  readonly acceptsGifts: readonly string[];
  /** Containers a fastening holds shut or has let open, by object id, whatever their archetype says. */
  readonly lids?: readonly { readonly objectId: string; readonly open: boolean }[];
}

/** Whether `entity` is a container standing open: its lid's say, else its archetype's. */
export function containerOpen(mobility: VisitorMobility | undefined, entity: WorldEntity) {
  const container = mobility?.archetypes.find(({ id }) => id === archetype(entity))?.container;
  if (!container) return false;
  return (
    mobility?.lids?.find(({ objectId }) => objectId === entity.objectId)?.open ?? container.open
  );
}

/** Physical state and its matching branch-local inventory projection. */
export interface MobilityState {
  readonly state: WorldState;
  readonly possessions: readonly Possession[];
}

interface SpaceReference {
  readonly id: string;
  readonly version: number;
}

interface InstalledSpace extends SpaceReference {
  readonly parent: SpaceReference | null;
}

type InstalledMap = VisitorMap & {
  readonly spaceDefinitions: readonly InstalledSpace[];
};

interface Visitor {
  readonly senses?: VisitorSenses;
  readonly spaceId: SpaceId;
  readonly personaId: WorldPersonaId;
  readonly roles: readonly string[];
  readonly presentPersonas: readonly WorldPersonaId[];
}

const verbs = {
  pickup: "pick up objects",
  drop: "drop carried objects",
  give: "give objects",
  placeInContainer: "put objects in containers",
  removeFromContainer: "take objects out of containers",
  moveWithinSpace: "move objects within this room",
  crossSpace: "carry objects between rooms",
};

function archetype(entity: WorldEntity) {
  return entity.archetypeId.split("@")[0]!;
}

/** List directly held objects in stable identity order. */
export function visitorInventory(possessions: readonly Possession[], personaId: WorldPersonaId) {
  return possessions
    .flatMap(({ objectId, holder }) =>
      holder.kind === "persona" && holder.personaId === personaId ? [objectId] : [],
    )
    .sort();
}

function resolve(
  policy: InstalledMap,
  visitor: Visitor,
  action: MobilityAction,
  objects: readonly WorldEntity[],
) {
  const bindings = policy.mobility?.bindings ?? [];
  const spaces = new Map<string, Map<number, InstalledSpace>>();
  for (const space of policy.spaceDefinitions) {
    const versions = spaces.get(space.id) ?? new Map<number, InstalledSpace>();
    versions.set(space.version, space);
    spaces.set(space.id, versions);
  }
  const rooms = new Set<InstalledSpace>();
  function includeAncestry(id: string): boolean {
    // Visitor endpoints identify rooms by ID alone. Parent references pin a version.
    const endpoints = spaces.get(id);
    if (endpoints?.size !== 1) return false;
    let room = endpoints.values().next().value;
    const path = new Set<InstalledSpace>();
    while (room && !rooms.has(room)) {
      if (path.has(room)) return false;
      path.add(room);
      if (!room.parent) break;
      room = spaces.get(room.parent.id)?.get(room.parent.version);
    }
    if (!room) return false;
    for (const visited of path) rooms.add(visited);
    return true;
  }
  const known =
    includeAncestry(visitor.spaceId) &&
    (action.kind !== "crossSpace" || includeAncestry(action.spaceId));
  const matching = (type: Binding["scopeType"], ids: readonly string[]) =>
    bindings.filter((b) => b.scopeType === type && ids.includes(b.scopeId));
  const chain = [
    ...bindings.filter((b) => b.scopeType === "world"),
    ...matching(
      "space",
      [...rooms].map((room) => room.id),
    ),
    ...matching("role", visitor.roles),
    ...matching("persona", [visitor.personaId]),
    ...matching("archetype", objects.map(archetype)),
    ...matching(
      "object",
      objects.map((o) => o.objectId),
    ),
  ];
  const versions = chain.map(({ policyId, policyVersion, scopeType, scopeId }) => ({
    policyId,
    policyVersion,
    scopeType,
    scopeId,
  }));
  if (!known) return { versions, denial: "The room hierarchy is unavailable." };
  const rules: Rule[] = [action.kind];
  if (action.kind !== "crossSpace") rules.push("moveWithinSpace");
  for (const binding of chain) {
    const denied = rules.find((rule) =>
      binding.scopeType === "world"
        ? binding.rules[rule] !== "allow"
        : binding.rules[rule] === "deny",
    );
    if (denied)
      return {
        versions,
        denial: `Visitors cannot ${verbs[denied]} here under ${binding.policyId}@${binding.policyVersion}.`,
      };
  }
  return {
    versions,
    denial:
      chain[0]?.scopeType === "world" ? null : "No world mobility policy permits this action.",
  };
}

/** Decide against one locked projection. Only a complete success returns a replacement. */
export function decideVisitorMobility(
  policy: InstalledMap,
  current: MobilityState,
  visitor: Visitor,
  action: MobilityAction,
) {
  const { state, possessions } = current;
  const { spaceId, personaId, senses } = visitor;
  if (action.kind !== "crossSpace") {
    const operands = [action.objectId];
    if ("containerId" in action) operands.push(action.containerId);
    if (action.kind === "give" && action.recipient.kind === "character")
      operands.push(action.recipient.objectId);
    for (const id of operands) {
      const denial = visitorTargetDenial(
        policy,
        state,
        spaceId,
        id,
        senses && { personaId, senses },
      );
      if (denial) return { ...denial, versions: [], objectIds: [] } as const;
    }
  }
  const entities = new Map(state.entities.map((entity) => [entity.objectId, entity]));
  const held = new Map(possessions.map(({ objectId, holder }) => [objectId, holder]));
  const inventory = visitorInventory(possessions, personaId);
  const moving = new Set(action.kind === "crossSpace" ? inventory : [action.objectId]);
  const children = new Map<ObjectId, ObjectId[]>();
  for (const entity of state.entities) {
    const parent = entity.containment?.containerId;
    if (!parent) continue;
    const siblings = children.get(parent) ?? [];
    siblings.push(entity.objectId);
    children.set(parent, siblings);
  }
  // Set iteration visits newly added descendants once, even for invalid cycles.
  let cycle = false;
  for (const id of moving) {
    for (const child of children.get(id) ?? []) {
      if (moving.has(child) || held.has(child)) cycle = true;
      moving.add(child);
    }
  }
  const objects = state.entities.filter((entity) => moving.has(entity.objectId));
  const mobility = policy.mobility;
  const container = "containerId" in action ? entities.get(action.containerId) : undefined;
  const { versions, denial } = resolve(
    policy,
    visitor,
    action,
    container ? [...objects, container] : objects,
  );
  const evidence = { versions, objectIds: [...moving] };
  const refuse = <C extends string>(code: C, reason: string) =>
    ({ ok: false, code, reason, ...evidence }) as const;
  if (denial) return refuse("policy-denied", denial);
  const local = (entity: WorldEntity) =>
    entity.spaceId === spaceId &&
    (!entity.lifecycle || entity.lifecycle.status === "active") &&
    policy.entities.some(({ id }) => id === entity.objectId);
  const profile = (entity: WorldEntity) =>
    mobility?.archetypes.find(({ id }) => id === archetype(entity));
  if (
    cycle ||
    objects.length !== moving.size ||
    held.size !== possessions.length ||
    objects.some(
      (entity) =>
        !local(entity) ||
        entity.containment?.kind !== "object" ||
        entity.needs ||
        entity.conversationMode,
    )
  )
    return refuse("unavailable", "That object is unavailable here.");
  for (const entity of objects) {
    const ceiling = profile(entity)?.mobility ?? "anchored";
    if (ceiling === "anchored") return refuse("anchored", "That object is fixed in place.");
    if (action.kind === "crossSpace" && ceiling === "space")
      return refuse("space-only", "That object must stay in this room.");
  }

  function accept(entities: readonly WorldEntity[], next: readonly Possession[]) {
    return { ok: true, ...evidence, state: { ...state, entities }, possessions: next } as const;
  }
  if (action.kind === "crossSpace") {
    const frame = state.spatialFrames.find((frame) => frame.frameId === action.frameId);
    if (
      !frame ||
      objects.some((entity) => entity.movement?.status === "active") ||
      inventory.some((id) => entities.get(id)?.containment?.containerId)
    )
      return refuse("invalid-crossing", "The carried objects cannot enter this room.");
    const pose = { frameId: frame.frameId, frameVersion: frame.version, coordinates: frame.origin };
    const result = accept(
      state.entities.map((entity) => {
        if (!moving.has(entity.objectId)) return entity;
        const { locationId: _location, movement: _route, ...item } = entity;
        return { ...item, spaceId: action.spaceId, pose };
      }),
      possessions,
    );
    // Actors left behind may still occupy a carried shelter or target a departing object.
    try {
      validateWorldState(result.state);
    } catch {
      return refuse("invalid-crossing", "The carried objects cannot enter this room.");
    }
    return result;
  }

  const object = entities.get(action.objectId)!;
  const { containerId: parent, ...base } = object.containment!;
  if (action.kind === "pickup" || action.kind === "removeFromContainer") {
    if (
      held.has(object.objectId) ||
      parent !== (action.kind === "pickup" ? undefined : action.containerId)
    )
      return refuse("wrong-placement", "That object is not available at that location.");
  } else if (parent || !inventory.includes(object.objectId)) {
    return refuse("not-held", "You are not carrying that object.");
  }

  if (action.kind === "placeInContainer" || action.kind === "removeFromContainer") {
    let ancestor = container;
    const seen = new Set<ObjectId>();
    while (ancestor) {
      const id = ancestor.objectId;
      if (
        seen.has(id) ||
        moving.has(id) ||
        !local(ancestor) ||
        !containerOpen(mobility, ancestor) ||
        (held.has(id) && !inventory.includes(id))
      )
        return refuse("inaccessible", "That container is inaccessible.");
      seen.add(id);
      const next: ObjectId | undefined = ancestor.containment?.containerId;
      if (!next) break;
      ancestor = entities.get(next);
    }
    if (!ancestor || !container?.containment)
      return refuse("inaccessible", "That container is inaccessible.");
    if (
      action.kind === "placeInContainer" &&
      (children.get(container.objectId)?.length ?? 0) >= container.containment.capacity
    )
      return refuse("full", "That container is full.");
  }

  const next = possessions.filter((p) => p.objectId !== object.objectId);
  if (action.kind === "give") {
    const recipient = action.recipient;
    if (recipient.kind === "character") {
      const actor = entities.get(recipient.objectId);
      if (
        !actor ||
        !local(actor) ||
        !(actor.needs || actor.conversationMode) ||
        actor.containment?.containerId ||
        held.has(actor.objectId) ||
        !mobility?.acceptsGifts.includes(actor.objectId)
      )
        return refuse("gift-refused", "That character cannot accept this gift here.");
    } else if (
      recipient.personaId === personaId ||
      !visitor.presentPersonas.includes(recipient.personaId)
    ) {
      return refuse("absent", "Choose another visitor in this room.");
    }
    next.push({ objectId: object.objectId, holder: recipient });
  } else if (action.kind === "pickup" || action.kind === "removeFromContainer") {
    next.push({ objectId: object.objectId, holder: { kind: "persona", personaId } });
  }
  const containment =
    action.kind === "placeInContainer" ? { ...base, containerId: action.containerId } : base;
  return accept(
    state.entities.map((entity) => (entity === object ? { ...entity, containment } : entity)),
    next,
  );
}
