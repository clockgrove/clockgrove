import type { ObjectId, WorldPersonaId } from "@clockgrove/contracts";
import {
  borneBy,
  bracesAfter,
  characterHolder,
  fitPart,
  type Holder,
  handsOnWays,
  heldForSomeone,
  isBorne,
  personaHolder,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";
import { withFastenings } from "./fastenings.js";
import {
  bodyOf,
  type CarryingRefusal,
  capital,
  carriedLoad,
  fitDenial,
  freeHands,
  peopleToLift,
  thingName,
  tooMuchWhy,
  VISITOR_BODY_KIND,
  visitorFact,
} from "./loads.js";
import { consentDenial } from "./owning.js";
import {
  ceilingOf,
  containerOpen,
  type InstalledMap,
  type MobilityAction,
  type MobilityState,
  type Possession,
  resolve,
  type Visitor,
  visitorInventory,
} from "./possessions.js";
import { closedAround, holdView, visitorTargetDenial } from "./reach.js";
import { visitorItemById } from "./things.js";

/** Whoever does an act: the visitor, or the character that acts as a persona of its own. */
const doerOf = ({ asked, personaId }: Visitor): Holder =>
  asked ? characterHolder(personaId as string as ObjectId) : personaHolder(personaId);

/** What someone bears with others, which their hands and strength count beside what they hold. */
export function sharedBy(state: WorldState, person: Holder): readonly ObjectId[] {
  const lift = borneBy(state, person);
  return lift === undefined ? [] : [lift.objectId];
}

/** The outermost thing `id` is in, or itself. */
function outermostOf(entities: ReadonlyMap<string, WorldEntity>, id: string): string {
  const seen = new Set<string>();
  let at = id;
  while (!seen.has(at)) {
    seen.add(at);
    at = entities.get(at)?.containment?.containerId ?? at;
  }
  return at;
}

/**
 * What every act that moves things in or out of a visitor's hands is refused for, whichever
 * family's it is; what passes is given to that family's rule.
 */
function begin(
  policy: InstalledMap,
  current: MobilityState,
  visitor: Visitor,
  action: MobilityAction,
) {
  policy = withFastenings(policy, current.state);
  const { state, possessions } = current;
  const { spaceId, personaId, senses } = visitor;
  const shared = visitor.shared ?? sharedBy(state, doerOf(visitor));
  const observer = visitor.asked?.by ?? personaId;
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
        senses && { personaId: observer, senses },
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
  if (
    (action.kind === "give" || action.kind === "placeInContainer") &&
    inventory.includes(action.objectId) &&
    heldForSomeone(state, action.objectId)
  )
    return {
      ok: false,
      code: "unavailable",
      reason: "That is being held for someone. End the holding first.",
      versions: [],
      objectIds: [],
    } as const;
  // What several bear is in no one's hands to move, nor is what is inside it.
  if (action.kind !== "crossSpace" && state.lifts !== undefined) {
    const operands: string[] = [action.objectId];
    if ("containerId" in action) operands.push(action.containerId);
    for (const id of operands)
      if (isBorne(state, outermostOf(entities, id)))
        return {
          ok: false,
          code: "unavailable",
          reason: "That is being carried by several people.",
          versions: [],
          objectIds: [],
        } as const;
  }
  const mobility = policy.mobility;
  const container = "containerId" in action ? entities.get(action.containerId) : undefined;
  const local = (entity: WorldEntity) =>
    entity.spaceId === spaceId &&
    (!entity.lifecycle || entity.lifecycle.status === "active") &&
    visitorItemById(policy, entity.objectId) !== undefined;
  /** Everything in `ids` moving at once, against the bindings and ceilings on each of it. */
  function examine(ids: ReadonlySet<ObjectId>) {
    const objects = state.entities.filter((entity) => ids.has(entity.objectId));
    const { versions, denial } = resolve(
      policy,
      visitor,
      action,
      container ? [...objects, container] : objects,
    );
    const evidence = { versions, objectIds: [...ids] };
    const refuse = <C extends string>(code: C, reason: string) =>
      ({ ok: false, code, reason, ...evidence }) as const;
    const examined = { objects, evidence, refuse } as const;
    const refusal = unmovable(ids, objects);
    if (denial) return { ...examined, refusal: refuse("policy-denied", denial) };
    return { ...examined, refusal: refusal && refuse(refusal[0], refusal[1]) };
  }
  function unmovable(
    ids: ReadonlySet<ObjectId>,
    objects: readonly WorldEntity[],
  ): readonly ["unavailable" | "anchored" | "space-only", string] | undefined {
    if (
      cycle ||
      objects.length !== ids.size ||
      held.size !== possessions.length ||
      objects.some(
        (entity) =>
          !local(entity) ||
          entity.containment?.kind !== "object" ||
          entity.needs ||
          entity.conversationMode,
      )
    )
      return ["unavailable", "That object is unavailable here."];
    for (const entity of objects) {
      const ceiling = ceilingOf(policy, entity.archetypeId);
      if (ceiling === "anchored") return ["anchored", "That object is fixed in place."];
      if (action.kind === "crossSpace" && ceiling === "space")
        return ["space-only", "That object must stay in this room."];
    }
    return undefined;
  }
  const { objects, evidence, refuse, refusal } = examine(moving);
  if (refusal) return refusal;

  const reserved = visitor.steadying ?? handsOnWays(state, doerOf(visitor));
  const visitorBody = freeHands(bodyOf(policy, visitor.asked?.body ?? VISITOR_BODY_KIND), reserved);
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
  const tie =
    action.kind !== "crossSpace" &&
    policy.fastenings &&
    mobility?.ties?.length &&
    tiedAcross(action.objectId);
  if (action.kind !== "crossSpace") {
    const here = { spaceId, personaId: observer, senses };
    if (entities.get(action.objectId)?.containment?.containerId) {
      const reason = closedAround(policy, current, here, action.objectId);
      if (reason) return refuse("inaccessible", reason);
    }
    if (tie) {
      const root = container && entities.get(outermostOf(entities, container.objectId) as ObjectId);
      if (
        action.kind !== "placeInContainer" ||
        !root ||
        held.has(root.objectId) ||
        root.heldBy ||
        root.movement?.status === "active"
      )
        return refuse(
          "fastened",
          holdView(policy, current, here).tie(
            tie,
            moving.has(tie.to as ObjectId) ? tie.to : tie.objectId,
          ),
        );
    }
  }
  const theirs = consentDenial(policy, state, visitor, ...harmed());
  if (theirs) return refuse(theirs.code, theirs.reason);
  /** What the act takes or locks away, and whoever or whatever it goes to: not what is on them already. */
  function harmed(): readonly [ids: readonly ObjectId[], to?: Holder | string] {
    const mine = (id: ObjectId) => carriedBy(id) === personaId;
    switch (action.kind) {
      case "pickup":
      case "removeFromContainer":
        return [[...moving].filter((id) => !mine(id))];
      case "placeInContainer":
        return mine(action.objectId) && mine(action.containerId)
          ? [[]]
          : [[...moving], action.containerId];
      case "give":
        // What they only hold for the giver stays the giver's to answer for.
        return action.hold ? [[]] : [[...moving], action.recipient];
      default:
        return [[]];
    }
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
  /** Whether this visitor can tell `id` from the rest, so that an answer may name it. */
  function knows(id: ObjectId) {
    return !visitorTargetDenial(
      policy,
      state,
      spaceId,
      id,
      senses && { personaId: observer, senses },
    );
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
      [objectId, containerId].every((id) => !id || knows(id)) &&
      resolve(policy, visitor, act, into ? [...things, into] : things).denial === null
    );
  }
  /** Whether a fastened tie has one end in `id` or what it holds and the other end outside. */
  function tiedAcross(id: ObjectId) {
    const along = new Set<string>([id]);
    for (const each of along)
      for (const child of children.get(each as ObjectId) ?? []) along.add(child);
    return (mobility?.ties ?? []).find(({ objectId, to }) => along.has(objectId) !== along.has(to));
  }
  /** One thing that would work instead: a container at hand that takes it, or leaving it be. */
  function instead(id: ObjectId, liftable = false) {
    const after = { ...state, entities: placed(undefined) };
    // Only a thing on its own, held or loose, can be put into a container.
    const bag =
      !entities.get(id)?.containment?.containerId &&
      state.entities.find((entity) => {
        const at = entity.objectId;
        if (
          at === id ||
          state.elements?.things[at]?.ash ||
          !local(entity) ||
          !containerOpen(mobility, entity)
        )
          return false;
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
    const moved = bracesAfter(state, { ...state, entities });
    return {
      ok: true,
      ...evidence,
      state:
        action.kind === "crossSpace"
          ? moved
          : fitPart(moved, action.objectId, action.kind === "drop"),
      possessions: next,
    } as const;
  }
  /** The answer with the acting thing's containment and holder changed and all else as it was. */
  function settled(
    object: WorldEntity,
    containment: WorldEntity["containment"],
    next: readonly Possession[],
  ) {
    return accept(
      state.entities.map((entity) =>
        entity === object ? ({ ...entity, containment } as WorldEntity) : entity,
      ),
      next,
    );
  }
  /** The refusal of lifting `id` beside what the visitor carries already. */
  function tooMuchToLift(id: ObjectId) {
    const what = capital(thingName(policy, id));
    // One that says how many it takes is lifted by no fewer, however strong they are, and whether or
    // not this world weighs what is carried.
    if (
      !state.elements?.things[id]?.ash &&
      !shared.includes(id) &&
      (visitorFact(policy, id, "people") ?? 1) !== 1
    )
      return refuse(
        "too-much",
        `${what} is too much for you to carry: it takes ${peopleToLift(policy, id)} to lift. You could ask someone here to lift it with you.`,
      );
    if (!policy.carrying && !(state.waySupport && reserved)) return undefined;
    const after = { ...state, entities: placed(undefined) };
    const load = carriedLoad(policy, after, visitorBody, [...inventory, id], shared);
    if (load.band === "too-much") {
      const alone = carriedLoad(policy, after, visitorBody, [id], shared);
      return refuse(
        "too-much",
        `${what} is too much for you to carry: ${tooMuchWhy(load, alone)}. ${instead(id, alone.band !== "too-much")}`,
      );
    }
    return undefined;
  }
  const act = {
    policy,
    visitor,
    state,
    possessions,
    shared,
    entities,
    held,
    inventory,
    moving,
    children,
    objects,
    container,
    visitorBody,
    tied: !!tie,
    examine,
    refuse,
    accept,
    settled,
    local,
    carriedBy,
    placed,
    permits,
    knows,
    instead,
    tooMuchToLift,
  } as const;
  const begun: { readonly act: typeof act } = { act };
  return begun;
}

/** An act that may go ahead, as its family's rule reads it. */
export type PossessionAct = Extract<ReturnType<typeof begin>, { act: unknown }>["act"];

type Accepted = ReturnType<PossessionAct["accept"]>;
type Refused<Code extends string> = {
  readonly versions: Accepted["versions"];
  readonly objectIds: ObjectId[];
  readonly ok: false;
  readonly code: Code;
  readonly reason: string;
};

export type PossessionAnswer =
  | Accepted
  | Refused<"invalid-crossing" | "fastened">
  | Refused<CarryingRefusal["code"]>
  | Refused<"wrong-placement" | "state-condition">
  | Refused<"not-held">
  | Refused<"inaccessible">
  | Refused<"full">
  | Refused<"gift-refused">
  | Refused<"will-not-climb">
  | Refused<"policy-denied" | "unavailable" | "anchored" | "space-only">
  | Refused<"not-yours">
  | Refused<"absent">;

/** One rule per kind of act, given by the family the act belongs to. */
export type PossessionRules = {
  readonly [Kind in MobilityAction["kind"]]?: (
    act: PossessionAct,
    action: MobilityAction & { readonly kind: Kind },
  ) => PossessionAnswer;
};

/** Decides an act by what all of them share, then by `rule`, its own family's. */
export function decidePossessionAct<Answer>(
  policy: InstalledMap,
  current: MobilityState,
  visitor: Visitor,
  action: MobilityAction,
  rule: (act: PossessionAct) => Answer,
) {
  const begun = begin(policy, current, visitor, action);
  return "act" in begun ? rule(begun.act) : begun;
}
