// package-export: *
import type { EventId, ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import {
  bracesAfter,
  dividedClaims,
  entitiesInside,
  findEntity,
  hasCharacter,
  isBorne,
  WORLD_MAX_THINGS,
  type WorldEntity,
  type WorldState,
  withClaims,
  withEntities,
  withoutThing,
} from "@clockgrove/domain";
import {
  blowSteps,
  type ConditionStep,
  fallSteps,
  loadSteps,
  mendRefusal,
  stepOn,
  wearSteps,
} from "../breakage.js";
import { type PerceiveOptions, perceiveVisitorDeed } from "../cognition/fold.js";
import { fullerObservations, type WorldPerceptionPolicy } from "../cognition/perceptions.js";
import { landing, lossesOf, nextFall, settlingOrder } from "../structures.js";
import { thingsInWorld } from "../world/executing.js";
import { gestatingCount } from "../world/things.js";
import { canCarry } from "./amounts.js";
import { fragments, massOf, sealed, substance, withDamage } from "./damage-matter.js";
import { withFastenings } from "./fastenings.js";
import { visitorDark } from "./light.js";
import { thingMass, VISITOR_BODY_KIND, visitorFact } from "./loads.js";
import { decideVisitorMobility } from "./mobility.js";
import { consentDenial } from "./owning.js";
import type { InstalledMap, MobilityAction, MobilityState, Visitor } from "./possessions.js";
import { visitorInView, visitorTargetDenial } from "./reach.js";

export type DamageAct =
  | { readonly kind: "hit"; readonly toolId: ObjectId; readonly targetId: ObjectId }
  | {
      readonly kind: "mend";
      readonly toolId: ObjectId;
      readonly targetId: ObjectId;
      readonly materialId: ObjectId;
    }
  | Extract<
      MobilityAction,
      { kind: "pickup" | "drop" | "placeInContainer" | "removeFromContainer" }
    >;

export interface DamageChange {
  readonly cause: EventId;
  readonly personaId: WorldPersonaId;
  readonly objectId: ObjectId;
  readonly spaceId: SpaceId;
  readonly how: "blow" | "wear" | "fall" | "load" | "mend" | "collapse";
  readonly from: ConditionStep | "standing";
  readonly to: ConditionStep | "fallen";
  readonly by?: string;
  readonly on?: string;
  readonly pieces?: readonly ObjectId[];
}

const refuse = (code: string, reason: string) => ({ ok: false, code, reason }) as const;
const body = () => refuse("no-harm", "A falling or breaking thing cannot hurt a body.");
const protectedBody = (thing: WorldEntity) =>
  hasCharacter(thing) || thing.containment?.kind === "persona-inventory";

function children(state: WorldState, id: string) {
  const all = new Set(entitiesInside(state.entities, id));
  for (const child of all)
    for (const nested of entitiesInside(state.entities, child)) all.add(nested);
  return [...all].map((key) => findEntity(state.entities, key)!);
}

export function locateSupports(before: WorldState, state: WorldState) {
  // Keep the standing place even after a post is carried away or replaced by pieces.
  if (state.structure?.some((part) => !part.build && !part.standingAt)) {
    state = {
      ...state,
      structure: state.structure.map((part) => {
        const thing = findEntity(before.entities, part.id);
        if (part.build || part.standingAt || !thing) return part;
        return { ...part, standingAt: { spaceId: thing.spaceId, pose: thing.pose } };
      }),
    };
  }
  return state;
}

function physicalFields(thing: WorldEntity) {
  const { objectId, spaceId, pose, damage, containment, physics, useCondition } = thing;
  return {
    objectId,
    spaceId,
    pose,
    ...(damage && { damage }),
    ...(containment && { containment }),
    ...(physics && { physics }),
    ...(useCondition && { useCondition }),
  };
}

/** Only changed physical fields and newborn pieces travel with an act. */
export interface DamageEffects {
  readonly changes: readonly DamageChange[];
  readonly revised: readonly ReturnType<typeof physicalFields>[];
  readonly pieces: readonly WorldEntity[];
  readonly removed: readonly ObjectId[];
}

export function replayDamage(before: WorldState, state: WorldState, effects: DamageEffects) {
  for (const id of effects.removed) {
    const change = effects.changes.find((c) => c.objectId === id && c.pieces);
    if (state.claims && change?.pieces) {
      let claims = state.claims;
      for (const part of change.pieces) claims = dividedClaims(claims, id, part);
      state = withClaims(state, claims);
    }
    state = withoutThing(state, id);
  }
  const updates = effects.revised.map((fields) => {
    const { useCondition: _, ...thing } = findEntity(state.entities, fields.objectId)!;
    return [fields.objectId, { ...thing, ...fields }] as const;
  });
  const settled = locateSupports(before, {
    ...state,
    entities: withEntities(state.entities, [
      ...updates,
      ...effects.pieces.map((t) => [t.objectId, t] as const),
    ]),
  });
  return bracesAfter(before, settled);
}

/** Decide a single visitor event against the locked world. */
export function decideDamage(
  policy: InstalledMap,
  current: MobilityState,
  visitor: Visitor,
  act: DamageAct,
  cause: EventId,
) {
  return settleDamage(policy, current, visitor, act, cause);
}

/** Preserve mobility evidence even when damage to a different thing refuses the move. */
export function moveWithDamage(
  policy: InstalledMap,
  current: MobilityState,
  visitor: Visitor,
  act: MobilityAction,
  cause: EventId,
  whole?: () => WorldState,
) {
  const movement = decideVisitorMobility(policy, current, visitor, act);
  const damage =
    movement.ok && act.kind !== "crossSpace" && act.kind !== "give"
      ? settleDamage(policy, current, visitor, act, cause, movement, whole)
      : undefined;
  return { movement, damage };
}

/** Check a previously decided act before committing its removal of a support. */
export function settleSupports(
  policy: InstalledMap,
  current: MobilityState,
  visitor: Visitor,
  after: MobilityState,
  cause: EventId,
) {
  return settleDamage(policy, current, visitor, { kind: "settle", after }, cause);
}

function settleDamage(
  policy: InstalledMap,
  current: MobilityState,
  visitor: Visitor,
  act: DamageAct | { kind: "settle"; after: MobilityState },
  cause: EventId,
  movement?: Extract<ReturnType<typeof decideVisitorMobility>, { ok: true }>,
  whole?: () => WorldState,
) {
  policy = withFastenings(policy, current.state);
  let { state, possessions } = current;
  const { personaId, spaceId } = visitor;
  const changes: DamageChange[] = [];
  const revised = new Map<ObjectId, WorldEntity>();
  const removed: ObjectId[] = [];
  const affected = new Set<string>();
  const get = (id: string) => findEntity(state.entities, id);
  const replace = (...things: WorldEntity[]) => {
    for (const thing of things) revised.set(thing.objectId, thing);
    state = {
      ...state,
      entities: withEntities(
        state.entities,
        things.map((t) => [t.objectId, t] as const),
      ),
    };
  };
  const remove = (id: ObjectId) => {
    const { ecology } = state;
    const tracks = (entry: { objectId: string }) => entry.objectId === id;
    if (
      ecology &&
      (ecology.perishables.some(tracks) ||
        ecology.waterHolders?.some(tracks) ||
        ecology.plants.some(tracks))
    )
      return refuse("ecology-bound", "That must stay in place for the world's ecology.");
    affected.add(id);
    removed.push(id);
    revised.delete(id);
    state = withoutThing(state, id);
    possessions = possessions.filter((p) => p.objectId !== id);
    return undefined;
  };
  let taken: Set<string> | undefined;
  function strain(
    thing: WorldEntity,
    steps: number,
    how: "wear" | "blow" | "fall" | "load",
    by?: string,
  ) {
    const { objectId: id, damage } = thing;
    const matter = substance(policy, thing);
    if (
      !matter ||
      !steps ||
      damage?.piece?.heap ||
      sealed(policy, id, "condition") ||
      matter.step === "broken"
    )
      return;
    if (protectedBody(thing)) return body();
    const to = stepOn(matter.step, steps);
    const change = {
      cause,
      personaId,
      objectId: id,
      spaceId: thing.spaceId,
      how,
      from: matter.step,
      to,
      ...(by && { by }),
    };
    affected.add(id);
    if (to !== "broken") {
      changes.push(change);
      replace({ ...thing, damage: { ...damage, cause, step: to } });
      return;
    }
    const world = whole?.() ?? current.state;
    taken ??= new Set([
      ...world.entities.map((t) => t.objectId),
      ...policy.entities.map((t) => t.id),
      ...(state.structure ?? []).map((part) => part.id),
    ]);
    const parts = fragments(policy, state, thing, cause, taken);
    const count = whole
      ? world.entities.length + state.entities.length - current.state.entities.length
      : thingsInWorld(state);
    if (count + gestatingCount(world) - 1 + parts.length > WORLD_MAX_THINGS)
      return refuse("world-full", "There is no room for the pieces.");
    for (const part of parts) taken.add(part.objectId);
    changes.push({ ...change, pieces: parts.map((p) => p.objectId) });
    const spilled = children(state, id);
    if (spilled.some(protectedBody)) return body();
    for (const child of spilled) affected.add(child.objectId);
    if (state.claims) {
      let claims = state.claims;
      for (const part of parts) claims = dividedClaims(claims, id, part.objectId);
      state = withClaims(state, claims);
    }
    const denied = remove(id);
    if (denied) return denied;
    replace(
      ...parts,
      ...spilled.map((child) => {
        const { containerId, ...loose } = child.containment!;
        return {
          ...child,
          pose: thing.pose,
          spaceId: thing.spaceId,
          containment: containerId === id ? loose : child.containment!,
        };
      }),
    );
    return undefined;
  }

  function use(action: Extract<DamageAct, { toolId: ObjectId }>) {
    const { targetId, toolId } = action;
    const ids = [targetId, toolId, ...(action.kind === "mend" ? [action.materialId] : [])];
    if (new Set(ids).size !== ids.length) return refuse("same-object", "Choose different things.");
    const view = visitorInView(policy, current, visitor, spaceId);
    for (const id of ids) {
      if (!view?.has(id) || get(id)?.useCondition?.consumed || isBorne(state, id))
        return refuse("target-unreachable", "That is out of reach.");
      const denial = visitorTargetDenial(
        policy,
        state,
        spaceId,
        id,
        visitor.senses && { personaId, senses: visitor.senses },
      );
      if (denial) return denial;
      if (protectedBody(get(id)!)) return body();
    }
    if (!view?.get(toolId)?.held) return refuse("not-held", "Carry the tool first.");
    const tool = get(toolId)!;
    const target = get(targetId)!;
    const weight = substance(policy, tool);
    const struck = substance(policy, target);
    const unknown = refuse("no-matter", "The mass and material must be known.");
    if (!weight || !struck) return unknown;
    if (sealed(policy, targetId, "condition")) return refuse("sealed", "That condition is final.");
    if (action.kind === "hit") {
      const denied = strain(target, blowSteps(weight, struck), "blow", toolId);
      if (denied) return denied;
    } else {
      const stuff = get(action.materialId)!;
      const material = substance(policy, stuff);
      if (!material) return unknown;
      if (sealed(policy, targetId, "mass")) return refuse("sealed", "That mass is final.");
      if (children(state, stuff.objectId).length || stuff.resource?.quantity)
        return refuse("not-empty", "Empty it first.");
      if (
        policy.mobility?.ties?.some((t) => t.objectId === stuff.objectId || t.to === stuff.objectId)
      )
        return refuse("fastened", "Unfasten it first.");
      const knows = visitorFact(policy, visitor.asked?.body ?? VISITOR_BODY_KIND, "mends");
      const denied = mendRefusal(struck, material, weight, Array.isArray(knows) ? knows : []);
      if (denied) return refuse(denied.code, denied.reason);
      const mass = struck.mass + material.mass;
      if (!Number.isSafeInteger(mass)) return refuse("too-much", "That would weigh too much.");
      affected.add(targetId);
      const blocked = remove(stuff.objectId);
      if (blocked) return blocked;
      const { useCondition, ...rest } = target;
      replace({
        ...rest,
        ...(useCondition?.opened && { useCondition: { opened: true } }),
        ...(target.physics && { physics: { ...target.physics, mass } }),
        damage: { ...target.damage, cause, step: "whole", mended: true, mass },
      });
      changes.push({
        cause,
        personaId,
        objectId: targetId,
        spaceId,
        how: "mend",
        from: struck.step,
        to: "whole",
        by: stuff.objectId,
      });
    }
    const uses = (tool.damage?.uses ?? 0) + 1;
    if (!Number.isSafeInteger(uses))
      return refuse("too-many-uses", "That tool has reached its use limit.");
    const worn = { ...tool, damage: { ...tool.damage, cause, uses } };
    replace(worn);
    return strain(worn, wearSteps(weight, uses), "wear");
  }

  if (act.kind === "settle") {
    ({ state, possessions } = act.after);
  } else if ("toolId" in act) {
    const denied = use(act);
    if (denied) return denied;
  } else {
    const moved = movement ?? decideVisitorMobility(policy, current, visitor, act);
    if (!moved.ok) return moved;
    ({ state, possessions } = moved);
    if (act.kind === "drop" || act.kind === "placeInContainer") {
      const thing = get(act.kind === "drop" ? act.objectId : act.containerId)!;
      const matter = substance(policy, thing);
      if (matter) {
        const load = () =>
          children(state, thing.objectId).reduce((sum, t) => sum + massOf(policy, t), 0);
        const denied =
          act.kind === "drop"
            ? strain(thing, fallSteps(matter), "fall")
            : strain(thing, loadSteps(matter, load()), "load", act.objectId);
        if (denied) return denied;
      }
    }
  }
  state = locateSupports(current.state, state);
  const ordered = settlingOrder(state.structure ?? []);
  const held = new Set<string>(possessions.map((p) => p.objectId));
  const loose = new Set(state.structure?.filter((p) => p.build && !p.standingAt).map((p) => p.id));
  const standing = (id: string) => {
    if (loose.has(id)) return false;
    const t = get(id);
    return (
      !!t &&
      !t.damage?.fallen &&
      !t.containment?.containerId &&
      !held.has(id) &&
      !isBorne(state, id) &&
      !t.useCondition?.broken &&
      !t.useCondition?.consumed
    );
  };
  const mass = (id: string) => massOf(policy, get(id)!);
  for (
    let part = nextFall(ordered, standing, mass);
    part;
    part = nextFall(ordered, standing, mass)
  ) {
    const falling = get(part.id)!;
    const contents = children(state, part.id);
    if (protectedBody(falling) || contents.some(protectedBody)) return body();
    const losses = lossesOf(ordered, part, standing);
    const by =
      changes.findLast((change) => losses.has(change.objectId))?.objectId ??
      losses.values().next().value;
    const { on, at } = landing(ordered, part.id, standing);
    // Follow a part already down to where it landed. A removed post instead leaves its standing place.
    const place = on
      ? get(on)!
      : get(at)?.damage?.fallen
        ? get(at)!
        : (state.structure?.find((p) => p.id === at)?.standingAt ?? falling);
    const position = { spaceId: place.spaceId, pose: place.pose };
    for (const child of contents) affected.add(child.objectId);
    affected.add(part.id);
    changes.push({
      cause,
      personaId,
      objectId: falling.objectId,
      spaceId: place.spaceId,
      how: "collapse",
      from: "standing",
      to: "fallen",
      ...(by && { by }),
      ...(on && { on }),
    });
    replace(
      { ...falling, ...position, damage: { ...falling.damage, cause, fallen: cause } },
      ...contents.map((t) => ({ ...t, ...position })),
    );
    if (on) {
      affected.add(on);
      const below = get(on)!;
      if (protectedBody(below)) return body();
      const tool = substance(policy, falling);
      const target = substance(policy, below);
      if (tool && target) {
        const denied = strain(below, blowSteps(tool, target), "blow", part.id);
        if (denied) return denied;
      }
    }
  }
  const denied = consentDenial(policy, current.state, visitor, affected);
  if (denied) return denied;
  if (act.kind === "mend" && policy.carrying) {
    const live = withDamage(policy, state);
    if (!canCarry(live, { state, possessions }, personaId))
      return refuse("too-much", "That would be too much to carry.");
    let parent = get(act.targetId)?.containment?.containerId;
    while (parent) {
      const bears = visitorFact(live, parent, "bears");
      const own = visitorFact(live, parent, "mass");
      if (
        typeof bears === "number" &&
        thingMass(live, state, parent) - (typeof own === "number" ? own : 0) > bears
      )
        return refuse("does-not-fit", "That would weigh too much for what holds it.");
      parent = get(parent)?.containment?.containerId;
    }
  }
  const pieces: WorldEntity[] = [];
  const fields: ReturnType<typeof physicalFields>[] = [];
  for (const thing of revised.values()) {
    if (findEntity(current.state.entities, thing.objectId)) fields.push(physicalFields(thing));
    else pieces.push(thing);
  }
  const effects: DamageEffects = { changes, removed, pieces, revised: fields };
  state = bracesAfter(current.state, state);
  return { ok: true, state, possessions, changes, effects } as const;
}

export interface DamageLight {
  readonly origin: SpaceId;
  readonly originLit: boolean;
  readonly lit: boolean;
}

/** Use the change's own journal identity so witnesses can distinguish successive falls. */
export function perceiveDamage(
  before: WorldState,
  state: WorldState,
  map: InstalledMap | DamageLight,
  policy: WorldPerceptionPolicy,
  change: DamageChange,
  source: { eventId: string; commandId: string; type: "visitor.use" | "visitor.mobility" },
  options: PerceiveOptions = {},
) {
  if (change.to !== "broken" && change.to !== "fallen") return [];
  const observe = (at: WorldState, spaceId: SpaceId) =>
    perceiveVisitorDeed(
      at,
      {
        ...source,
        targetId: change.objectId,
        spaceId,
        lit:
          "originLit" in map
            ? at === state
              ? map.lit
              : map.originLit
            : !visitorDark(map, spaceId, at),
        audible: true,
        deeds: [],
      },
      policy,
      options,
    );
  const prior = { ...before, revision: state.revision };
  if (change.to === "broken") return observe(prior, change.spaceId);
  const arrival = observe(state, change.spaceId);
  const from =
    "originLit" in map ? map.origin : findEntity(before.entities, change.objectId)?.spaceId;
  if (!from || from === change.spaceId) return arrival;
  const sides = [arrival, observe(prior, from)];
  const kept = fullerObservations(
    sides.map((side) => ({
      perceptions: side.filter(({ draft }) => draft.type === "PerceptionRecorded"),
      episodes: side.filter(({ draft }) => draft.type !== "PerceptionRecorded"),
    })),
  );
  return [...kept.perceptions, ...kept.episodes];
}
