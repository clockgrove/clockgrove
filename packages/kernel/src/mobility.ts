import type { ObjectId, SpaceId, SpatialFrameId, WorldPersonaId } from "@clockgrove/contracts";
import type { WorldEntity, WorldState } from "@clockgrove/domain";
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
}

/** Physical state and its matching branch-local inventory projection. */
export interface MobilityState {
  readonly state: WorldState;
  readonly possessions: readonly Possession[];
}

interface Visitor {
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
  policy: VisitorMobility | undefined,
  visitor: Visitor,
  action: MobilityAction,
  objects: readonly WorldEntity[],
) {
  const bindings = policy?.bindings ?? [];
  const rooms = [visitor.spaceId];
  if (action.kind === "crossSpace" && action.spaceId !== visitor.spaceId)
    rooms.push(action.spaceId);
  const matching = (type: Binding["scopeType"], ids: readonly string[]) =>
    bindings.filter((b) => b.scopeType === type && ids.includes(b.scopeId));
  const chain = [
    ...bindings.filter((b) => b.scopeType === "world"),
    ...matching("space", rooms),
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
  policy: VisitorMap,
  current: MobilityState,
  visitor: Visitor,
  action: MobilityAction,
) {
  const { state, possessions } = current;
  const { spaceId, personaId } = visitor;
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
  const { versions, denial } = resolve(mobility, visitor, action, objects);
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
    if (!frame || inventory.some((id) => entities.get(id)?.containment?.containerId))
      return refuse("invalid-crossing", "The carried objects cannot enter this room.");
    const pose = { frameId: frame.frameId, frameVersion: frame.version, coordinates: frame.origin };
    return accept(
      state.entities.map((entity) => {
        if (!moving.has(entity.objectId)) return entity;
        const { locationId: _location, ...item } = entity;
        return { ...item, spaceId: action.spaceId, pose };
      }),
      possessions,
    );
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
    const container = entities.get(action.containerId);
    let ancestor = container;
    const seen = new Set<ObjectId>();
    while (ancestor) {
      const id = ancestor.objectId;
      if (
        seen.has(id) ||
        moving.has(id) ||
        !local(ancestor) ||
        !profile(ancestor)?.container?.open ||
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
