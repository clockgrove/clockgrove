import type { ObjectId, SpaceId, SpatialFrameId, WorldPersonaId } from "@clockgrove/contracts";
import { validateWorldState, type WorldEntity, type WorldState } from "@clockgrove/domain";
import { isBroughtArchetype } from "./brought.js";
import {
  bodyKind,
  bodyOf,
  type CarryingMap,
  carriedLoad,
  fitDenial,
  freeHands,
  thingName,
  tooMuchWhy,
  VISITOR_BODY_KIND,
  wayDenial,
} from "./carrying.js";
import { type VisitorSenses, visitorItemById, visitorTargetDenial } from "./visitor-senses.js";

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
  | {
      readonly kind: "give";
      readonly objectId: ObjectId;
      readonly recipient: Holder;
      /**
       * What the recipient already bears with another and how many hands they keep on ways they
       * steady (together.md), counted against what they can carry. `hold`: they hold it for the
       * giver, so a character takes it without accepting gifts.
       */
      readonly recipientShared?: readonly ObjectId[];
      readonly recipientSteadying?: number;
      readonly hold?: true;
    }
  | {
      readonly kind: "crossSpace";
      readonly spaceId: SpaceId;
      readonly frameId: SpatialFrameId;
      /** The exit taken from the visitor's room, whose way a carrying world reads. */
      readonly exit?: string;
    };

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
  /** Things a fastened chain, nail or lock holds to another, as each tie's two ends. */
  readonly ties?: readonly { readonly objectId: string; readonly to: string }[];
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

type InstalledMap = CarryingMap & {
  readonly spaceDefinitions: readonly InstalledSpace[];
};

interface Visitor {
  readonly senses?: VisitorSenses;
  readonly spaceId: SpaceId;
  readonly personaId: WorldPersonaId;
  readonly roles: readonly string[];
  readonly presentPersonas: readonly WorldPersonaId[];
  /** Things this visitor bears with another person, held by either of them (together.md). */
  readonly shared?: readonly ObjectId[];
  /** How many of their hands are kept on ways they steady, which carry nothing else. */
  readonly steadying?: number;
  /** What others carry through a way at once with this visitor: the way bears it too. */
  readonly alongside?: readonly ObjectId[];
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

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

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

interface PlacedBinding {
  readonly binding: Binding;
  readonly position: number;
}
type BindingIndex = ReadonlyMap<
  Binding["scopeType"],
  ReadonlyMap<string, readonly PlacedBinding[]>
>;
const bindingIndexes = new WeakMap<readonly Binding[], BindingIndex>();

/** A pack's bindings by scope, built once per pack, so an act reads only those on what it touches. */
function bindingsOf(bindings: readonly Binding[]): BindingIndex {
  const index = bindingIndexes.get(bindings);
  if (index !== undefined) return index;
  const built = new Map<Binding["scopeType"], Map<string, PlacedBinding[]>>();
  for (const [position, binding] of bindings.entries()) {
    const scopes = built.get(binding.scopeType) ?? new Map<string, PlacedBinding[]>();
    built.set(binding.scopeType, scopes);
    scopes.set(binding.scopeId, [...(scopes.get(binding.scopeId) ?? []), { binding, position }]);
  }
  bindingIndexes.set(bindings, built);
  return built;
}

/** Builds the index of a pack's bindings; `indexVisitorMap` calls it. */
export function indexVisitorBindings({ mobility }: Pick<InstalledMap, "mobility">): void {
  if (mobility !== undefined) bindingsOf(mobility.bindings);
}

function resolve(
  policy: InstalledMap,
  visitor: Visitor,
  action: MobilityAction,
  objects: readonly WorldEntity[],
) {
  const bindings = bindingsOf(policy.mobility?.bindings ?? []);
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
    [...new Set(ids)]
      .flatMap((id) => bindings.get(type)?.get(id) ?? [])
      .sort((left, right) => left.position - right.position)
      .map(({ binding }) => binding);
  const chain = [
    ...matching("world", [...(bindings.get("world")?.keys() ?? [])]),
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
  const shared = visitor.shared ?? [];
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
    visitorItemById(policy, entity.objectId) !== undefined;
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
    const ceiling =
      profile(entity)?.mobility ?? (isBroughtArchetype(entity.archetypeId) ? "world" : "anchored");
    if (ceiling === "anchored") return refuse("anchored", "That object is fixed in place.");
    if (action.kind === "crossSpace" && ceiling === "space")
      return refuse("space-only", "That object must stay in this room.");
  }

  const visitorBody = freeHands(bodyOf(policy, VISITOR_BODY_KIND), visitor.steadying);
  /** Who holds the inventory root that `id` is in, if a visitor does. */
  function carriedBy(id: ObjectId): WorldPersonaId | undefined {
    let at: WorldEntity | undefined = entities.get(id);
    const seen = new Set<ObjectId>();
    while (at && !seen.has(at.objectId)) {
      seen.add(at.objectId);
      const holder = held.get(at.objectId);
      if (holder) return holder.kind === "persona" ? holder.personaId : undefined;
      const parent = at.containment?.containerId;
      at = parent ? entities.get(parent) : undefined;
    }
    return;
  }
  /** The entities after the acting thing moves into `containerId`, or out of any container. */
  function placed(containerId: ObjectId | undefined) {
    if (action.kind === "crossSpace") return state.entities;
    return state.entities.map((entity) => {
      if (entity.objectId !== action.objectId || !entity.containment) return entity;
      const { containerId: _parent, ...base } = entity.containment;
      return { ...entity, containment: containerId ? { ...base, containerId } : base };
    });
  }
  /**
   * Whether this visitor may put `objectId` down, or into `containerId`: both known to their
   * senses, and the mobility policy allowing the act on it and everything inside it.
   */
  function permits(objectId: ObjectId, containerId?: ObjectId) {
    const ids = new Set([objectId]);
    for (const id of ids) for (const child of children.get(id) ?? []) ids.add(child);
    const things = state.entities.filter((entity) => ids.has(entity.objectId));
    const into = containerId && entities.get(containerId);
    const act: MobilityAction = containerId
      ? { kind: "placeInContainer", objectId, containerId }
      : { kind: "drop", objectId };
    return (
      [objectId, containerId].every(
        (id) =>
          !id || !visitorTargetDenial(policy, state, spaceId, id, senses && { personaId, senses }),
      ) && resolve(policy, visitor, act, into ? [...things, into] : things).denial === null
    );
  }
  /** Whether a fastened tie has one end in `id` or what it holds and the other end outside. */
  function tiedAcross(id: ObjectId) {
    const along = new Set<string>([id]);
    for (const each of along)
      for (const child of children.get(each as ObjectId) ?? []) along.add(child);
    return (mobility?.ties ?? []).some(({ objectId, to }) => along.has(objectId) !== along.has(to));
  }
  /** One thing that would work instead: a container at hand that takes it, or leaving it be. */
  function instead(id: ObjectId, liftable = false) {
    const after = { ...state, entities: placed(undefined) };
    // Only a thing on its own, held or loose, can be put into a container.
    const bag =
      !entities.get(id)?.containment?.containerId &&
      state.entities.find((entity) => {
        const at = entity.objectId;
        if (at === id || !local(entity) || !containerOpen(mobility, entity)) return false;
        // A bag the visitor holds, or one lying loose: never one inside another or another's.
        if (!entity.containment || entity.containment.containerId) return false;
        const holder = held.get(at);
        if (holder && (holder.kind !== "persona" || holder.personaId !== personaId)) return false;
        if ((children.get(at)?.length ?? 0) >= entity.containment.capacity) return false;
        if (!permits(id, at)) return false;
        if (fitDenial(policy, after, id, at)) return false;
        if (!holder) return true;
        // A thing tied to another goes into nothing carried, or the tie would walk off with it.
        if (tiedAcross(id)) return false;
        const into = {
          ...after,
          entities: after.entities.map((each) =>
            each.objectId === id && each.containment
              ? { ...each, containment: { ...each.containment, containerId: at } }
              : each,
          ),
        };
        return (
          carriedLoad(
            policy,
            into,
            visitorBody,
            inventory.filter((each) => each !== id),
            shared,
          ).band !== "too-much"
        );
      });
    if (bag) return `You could put it in ${thingName(policy, bag.objectId)}.`;
    if (liftable) {
      const lighter = inventory.find(
        (other) =>
          permits(other) &&
          carriedLoad(
            policy,
            after,
            visitorBody,
            [...inventory.filter((each) => each !== other), id],
            shared,
          ).band !== "too-much",
      );
      if (lighter) return `You could put down ${thingName(policy, lighter)} first.`;
    }
    return inventory.includes(id)
      ? "You could keep holding it."
      : "You could leave it where it is.";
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
    const exit = policy.spaces
      .find(({ id }) => id === spaceId)
      ?.exits.find(({ name }) => name === action.exit);
    if (policy.carrying && exit) {
      const denied = wayDenial(
        policy,
        state,
        visitorBody,
        inventory,
        exit,
        { from: spaceId, to: action.spaceId },
        (id) => permits(id),
        shared,
        visitor.alongside,
      );
      if (denied) return refuse(denied.code, denied.reason);
    }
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
  } else if (
    parent ||
    (!inventory.includes(object.objectId) &&
      // A carrying world lets a visitor heave a loose thing straight into a container at hand.
      !(policy.carrying && action.kind === "placeInContainer" && !held.has(object.objectId)))
  ) {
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
    if (policy.carrying && action.kind === "placeInContainer") {
      const misfit = fitDenial(policy, state, object.objectId, container.objectId);
      if (misfit) return refuse("does-not-fit", `${misfit} ${instead(object.objectId)}`);
      if (carriedBy(container.objectId) === personaId) {
        const after = { ...state, entities: placed(container.objectId) };
        if (
          carriedLoad(
            policy,
            after,
            visitorBody,
            inventory.filter((id) => id !== object.objectId),
            shared,
          ).band === "too-much"
        )
          return refuse(
            "too-much",
            `That would be too much for you to carry. ${instead(object.objectId)}`,
          );
      }
    }
  }
  if (policy.carrying && (action.kind === "pickup" || action.kind === "removeFromContainer")) {
    const after = { ...state, entities: placed(undefined) };
    const load = carriedLoad(policy, after, visitorBody, [...inventory, object.objectId], shared);
    if (load.band === "too-much") {
      const alone = carriedLoad(policy, after, visitorBody, [object.objectId], shared);
      const what = thingName(policy, object.objectId);
      return refuse(
        "too-much",
        `${capital(what)} is too much for you to carry: ${tooMuchWhy(load, alone)}. ${instead(object.objectId, alone.band !== "too-much")}`,
      );
    }
  }
  if (policy.carrying && action.kind === "give") {
    const recipient = action.recipient;
    const character = recipient.kind === "character" && entities.get(recipient.objectId);
    const kind = character ? bodyKind(character) : VISITOR_BODY_KIND;
    const theirs = possessions.flatMap(({ objectId, holder }) =>
      (holder.kind === "persona" &&
        recipient.kind === "persona" &&
        holder.personaId === recipient.personaId) ||
      (holder.kind === "character" &&
        recipient.kind === "character" &&
        holder.objectId === recipient.objectId)
        ? [objectId]
        : [],
    );
    if (
      (recipient.kind === "persona" || character) &&
      carriedLoad(
        policy,
        state,
        freeHands(bodyOf(policy, kind), action.recipientSteadying),
        [...theirs, object.objectId],
        action.recipientShared,
      ).band === "too-much"
    )
      return refuse(
        "too-much",
        `They cannot carry ${thingName(policy, object.objectId)} as well. You could keep it instead.`,
      );
  }

  const next = possessions.filter((p) => p.objectId !== object.objectId);
  if (action.kind === "give") {
    const recipient = action.recipient;
    if (recipient.kind === "character") {
      const actor = entities.get(recipient.objectId);
      if (
        !actor ||
        !local(actor) ||
        (!action.hold &&
          (!(actor.needs || actor.conversationMode) ||
            !mobility?.acceptsGifts.includes(actor.objectId))) ||
        actor.containment?.containerId ||
        held.has(actor.objectId)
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
