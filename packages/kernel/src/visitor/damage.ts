// package-export: *

import {
  decodeOpaqueId,
  type EventId,
  type ObjectId,
  type SpaceId,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import {
  bracesAfter,
  canBeAmount,
  claimOn,
  claimsAfterDamage as claimsAfter,
  entitiesInside,
  findEntity,
  finishDamage,
  hasCharacter,
  isBorne,
  isCharacter,
  locateSupports,
  madeAmountId,
  physicalFields,
  replayPhysicalDamage,
  visitorKey,
  WORLD_MAX_THINGS,
  type WorldEntity,
  type WorldState,
  withEntities,
  withoutChoicesOf,
  withoutThing,
} from "@clockgrove/domain";
import {
  blowSteps,
  CONDITION_STEPS,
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
import { MADE_AMOUNTS_MAX, madeInWorld } from "../world/amount-rules.js";
import { thingsInWorld } from "../world/executing.js";
import { screenedByCover } from "../world/pursuit.js";
import { gestatingCount } from "../world/things.js";
import { driftingSupports } from "../world/waters.js";
import { canCarry } from "./amounts.js";
import { isAsh } from "./ash.js";
import { bankPlacement } from "./banking.js";
import { sensesOf, visitorsOf } from "./bodies.js";
import { visitorBodySenses } from "./body-senses.js";
import {
  fewer,
  fragments,
  isGroup,
  loadOf,
  madeWhole,
  oneOf,
  sealed,
  storedMass,
  substance,
  withDamage,
} from "./damage-matter.js";
import { withFastenings } from "./fastenings.js";
import { type HarmChange, type HarmIncident, type HarmTarget, settleHarm } from "./harm.js";
import { visitorDark, visitorRoomSight } from "./light.js";
import { isAmount, thingMass, VISITOR_BODY_KIND, visitorFact, visitorFactRecord } from "./loads.js";
import { decideVisitorMobility } from "./mobility.js";
import { damageDenial, fireDenial } from "./owning.js";
import { otherBuild } from "./player-profile.js";
import {
  ceilingOf,
  type InstalledMap,
  type MobilityAction,
  type MobilityState,
  type Visitor,
} from "./possessions.js";
import { holdView, visitorInView, visitorTargetDenial } from "./reach.js";
import type { BreakLoss } from "./restore.js";
import { visitorItemById } from "./things.js";
import { type BodyLimits, bodyLimits, residentUses } from "./witnesses.js";

type DamageVisitor = Visitor & {
  readonly contact?: { readonly actor: HarmTarget; readonly criticalHealth: number };
};
export type DamageAct =
  | { readonly kind: "strike"; readonly toolId: ObjectId; readonly targetId: WorldPersonaId }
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

export interface DamageChange<P extends WorldPersonaId | undefined = WorldPersonaId> {
  readonly cause: EventId;
  readonly personaId: P;
  readonly objectId: ObjectId;
  readonly spaceId: SpaceId;
  readonly how: "blow" | "wear" | "fall" | "load" | "mend" | "collapse";
  readonly from: ConditionStep | "standing";
  readonly to: ConditionStep | "fallen";
  readonly by?: string;
  readonly on?: string;
  readonly pieces?: readonly ObjectId[];
  readonly spilled?: readonly ObjectId[];
  /** The one of a group that was cracked or mended and lies apart, or what mended pieces are again. */
  readonly made?: ObjectId;
}

function rejoinable(thing: WorldEntity | undefined) {
  const piece = thing?.damage?.piece;
  return piece && !piece.heap ? piece.whole : undefined;
}

/** Preview each possible repair without publishing any of its effects. A look has no journal event. */
export function* mendingMaterials<T extends { entity: WorldEntity }>(
  policy: InstalledMap,
  current: MobilityState,
  visitor: DamageVisitor,
  tool: WorldEntity,
  target: WorldEntity,
  things: readonly T[],
  cause: EventId = decodeOpaqueId("mend-preview", "EventId"),
) {
  if (tool.objectId === target.objectId) return;
  if (visitorFactRecord(policy, visitor.asked?.body ?? VISITOR_BODY_KIND, "mends")?.secret) return;
  const struck = substance(policy, target);
  // Only reassembly can mend a whole piece. Let the command decide which pieces fit.
  if (!struck || (struck.step === "whole" && !rejoinable(target))) return;
  for (const thing of things) {
    const action = {
      kind: "mend",
      toolId: tool.objectId,
      targetId: target.objectId,
      materialId: thing.entity.objectId,
    } as const;
    if (decideDamage(policy, current, visitor, action, cause).ok) yield thing;
  }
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

export { locateSupports };
/** Only changed physical fields and newborn pieces travel with an act. */
export interface DamageEffects<P extends WorldPersonaId | undefined = WorldPersonaId> {
  /** Private journal data, never part of a witness notice. */
  readonly harm?: { readonly changes: readonly HarmChange[]; readonly criticalHealth: number };
  readonly losses?: readonly BreakLoss[];
  readonly changes: readonly DamageChange<P>[];
  readonly revised: readonly ReturnType<typeof physicalFields>[];
  readonly pieces: readonly WorldEntity[];
  readonly removed: readonly ObjectId[];
}

export function replayDamage(before: WorldState, state: WorldState, effects: DamageEffects) {
  return replayPhysicalDamage(before, state, effects);
}

/** Decide a single visitor event against the locked world. */
export function decideDamage(
  policy: InstalledMap,
  current: MobilityState,
  visitor: DamageVisitor,
  act: DamageAct,
  cause: EventId,
) {
  return settleDamage(policy, current, visitor, act, cause);
}

/** Preserve mobility evidence even when damage to a different thing refuses the move. */
export function moveWithDamage(
  policy: InstalledMap,
  current: MobilityState,
  visitor: DamageVisitor,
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
  visitor: DamageVisitor,
  after: MobilityState,
  cause: EventId,
  brokenId?: ObjectId,
) {
  return settleDamage(
    policy,
    current,
    visitor,
    { kind: "settle", after, ...(brokenId && { brokenId }) },
    cause,
  );
}

/** Environmental losses have no acting visitor. The caller checks every affected thing
 * against each responsible holder before accepting the result. */
export function settleExposure(
  policy: InstalledMap,
  current: MobilityState,
  root: WorldEntity,
  cause: EventId,
  loss: "fire" | "water",
  absent: ReadonlySet<string>,
  criticalHealth?: number,
) {
  return settleDamage(
    policy,
    current,
    { personaId: undefined, spaceId: root.spaceId },
    { kind: "exposure", root, loss, absent, criticalHealth },
    cause,
  );
}

function settleDamage<P extends WorldPersonaId | undefined>(
  policy: InstalledMap,
  current: MobilityState,
  actor: (DamageVisitor | { personaId: undefined; spaceId: SpaceId }) & { personaId: P },
  act:
    | DamageAct
    | { kind: "settle"; after: MobilityState; brokenId?: ObjectId }
    | {
        kind: "exposure";
        root: WorldEntity;
        loss: "fire" | "water";
        absent: ReadonlySet<string>;
        criticalHealth: number | undefined;
      },
  cause: EventId,
  movement?: Extract<ReturnType<typeof decideVisitorMobility>, { ok: true }>,
  whole?: () => WorldState,
) {
  policy = withFastenings(policy, current.state);
  let { state, possessions } = current;
  const { personaId, spaceId } = actor;
  const visitor = "roles" in actor ? actor : undefined;
  const changes: DamageChange<P>[] = [];
  const contacts: HarmIncident[] = [];
  const criticalHealth =
    act.kind === "exposure" ? act.criticalHealth : visitor?.contact?.criticalHealth;
  const wrecks: BreakLoss[] = [];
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
    // Removing a container detaches its direct children, even during a cascade.
    if (policy.games?.length) {
      if (bankPlacement(policy, id, get(id)?.containment?.containerId))
        return refuse("inaccessible", "That deposit is permanent.");
      for (const child of entitiesInside(state.entities, id))
        if (bankPlacement(policy, child, id))
          return refuse("inaccessible", "That deposit is permanent.");
    }
    const { ecology } = state;
    const tracks = (entry: { objectId: string }) => entry.objectId === id;
    if (
      ecology &&
      (ecology.perishables.some(tracks) ||
        ecology.waterHolders?.some(tracks) ||
        ecology.plants.some(tracks))
    )
      return refuse("ecology-bound", "That must stay in place for the world's ecology.");
    removed.push(id);
    revised.delete(id);
    state = withoutThing(state, id);
    possessions = possessions.filter((p) => p.objectId !== id);
    return undefined;
  };
  let taken: Set<string> | undefined;
  const takenIds = () => {
    taken ??= new Set([
      ...(whole?.() ?? current.state).entities.map((t) => t.objectId),
      ...policy.entities.map((t) => t.id),
      ...(state.structure ?? []).map((part) => part.id),
    ]);
    return taken;
  };
  const crowded = (more: number, made: boolean) => {
    const world = whole?.() ?? current.state;
    const count = whole
      ? world.entities.length + state.entities.length - current.state.entities.length
      : thingsInWorld(state);
    const madeHere = (at: WorldState) => at.entities.filter((thing) => thing.made).length;
    return (
      count + gestatingCount(world) + more > WORLD_MAX_THINGS ||
      // What this act has made so far counts too.
      (made && madeInWorld(world) + madeHere(state) - madeHere(current.state) >= MADE_AMOUNTS_MAX)
    );
  };
  /** One unit out of a group, which a blow or a mend meets alone. */
  const apart = (group: WorldEntity) => {
    const { kind } = group.resource!;
    let nth = 0;
    let id = madeAmountId(state, kind);
    while (takenIds().has(id) || get(id)) id = madeAmountId(state, kind, ++nth);
    takenIds().add(id);
    return oneOf(policy, group, id);
  };
  // Replay has no pack facts with which to distinguish a purse from a pile of coins.
  const damageFrom = (thing: WorldEntity) => ({
    ...thing.damage,
    ...(canBeAmount(thing) && !isAmount(policy, thing) && { holder: true as const }),
    cause,
  });

  function strain(
    thing: WorldEntity,
    steps: number,
    how: "wear" | "blow" | "fall" | "load",
    by?: string,
  ) {
    const { objectId: id, damage } = thing;
    if (visitorItemById(policy, id)?.protected) return;
    if (isAsh(state, id)) return;
    // A blow has one target. A fall or a load meets every unit of a group.
    const single = (how === "blow" || how === "wear") && isGroup(policy, thing);
    const matter = substance(policy, thing, !single);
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
    const one = single ? apart(thing) : thing;
    if (to !== "broken" && single) {
      if (crowded(1, true)) return refuse("world-full", "There is no room to set one apart.");
      const made = { ...change, made: one.objectId };
      changes.push(made);
      state = claimsAfter(state, [made]);
      replace(fewer(thing), { ...one, damage: { ...one.damage, cause, step: to } });
      return;
    }
    if (to !== "broken") {
      changes.push(change);
      replace({ ...thing, damage: { ...damageFrom(thing), step: to } });
      return;
    }
    const parts = fragments(policy, state, one, thing, cause, takenIds());
    if (
      (state.breaks?.length ?? 0) + wrecks.length >= WORLD_MAX_THINGS ||
      crowded(parts.length - (single ? 0 : 1), false)
    )
      return refuse("world-full", "There is no room for the pieces.");
    for (const part of parts) takenIds().add(part.objectId);
    const broke = { ...change, pieces: parts.map((p) => p.objectId) };
    const claim = claimOn(state, "thing", id);
    const bindings = !single && state.assetBindings?.filter((b) => b.subjectId === id);
    const links =
      !single && state.structuralRelationships?.filter((r) => r.fromId === id || r.toId === id);
    // Remember sight of the original even if its last loose fragment is later spent.
    const visibleToRoom = visitorInView(
      policy,
      { state, possessions },
      "public",
      thing.spaceId,
    )?.has(id);
    const visitors = visitorsOf(state);
    const senses = sensesOf(visitors, undefined);
    const seenBy = visitorRoomSight(policy, thing.spaceId, state, senses).visible
      ? state.visitors
          ?.filter(
            (body) =>
              body.spaceId === thing.spaceId &&
              !body.steppedOut &&
              (visibleToRoom ||
                visitorInView(
                  policy,
                  { state, possessions },
                  { personaId: body.personaId, senses: sensesOf(visitors, body) },
                  thing.spaceId,
                )?.has(id)),
          )
          .map(visitorKey)
      : undefined;
    wrecks.push({
      ...(seenBy?.length && { seenBy }),
      cause,
      thing: one,
      source: id,
      pieces: broke.pieces,
      ...(claim && { claim }),
      ...(bindings && bindings.length && { bindings }),
      ...(links && links.length && { links }),
    });
    if (single) {
      changes.push(broke);
      state = claimsAfter(state, [broke]);
      replace(fewer(thing), ...parts);
      return;
    }
    const spilled = children(state, id);
    if (spilled.some(protectedBody)) return body();
    changes.push(
      spilled.length ? { ...broke, spilled: spilled.map((child) => child.objectId) } : broke,
    );
    for (const child of spilled) affected.add(child.objectId);
    state = claimsAfter(state, [broke]);
    const denied = remove(id);
    if (denied) return denied;
    replace(
      ...parts,
      ...spilled.map(({ objectId, containment }) => {
        // As it is now: it may have been sheltered by what broke.
        const child = { ...get(objectId)!, containment };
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

  let mendedId: ObjectId | undefined;
  /**
   * Mends a piece of a made thing with another of it: once none is missing, they are that thing. A
   * piece that is all of it, as of a thing too light to part, is that thing again by itself.
   */
  function rejoin(target: WorldEntity, stuff: WorldEntity, mass: number) {
    const { objectId } = target;
    const whole = target.damage!.piece!.whole!;
    const missing = state.entities.some(
      (t) => t !== target && t !== stuff && t.damage?.piece?.whole?.objectId === whole.objectId,
    );
    const complete = !missing && mass === whole.mass && !get(whole.objectId);
    const alone = stuff === target;
    if (alone && !complete)
      return refuse("missing-piece", "Mend it with another piece of the same thing.");
    if (complete && children(state, objectId).length) return refuse("not-empty", "Empty it first.");
    if (complete && crowded(alone ? 0 : -1, true))
      return refuse("world-full", "There is no room to put it together.");
    const held = possessions.find((p) => p.objectId === objectId);
    // What is fixed in place comes together where it can stay, in no hands and no container.
    if (
      complete &&
      (held || target.containment?.containerId) &&
      ceilingOf(policy, whole.archetypeId) === "anchored"
    )
      return refuse("anchored", "It must stay where it is mended: put the pieces down first.");
    const change = {
      cause,
      personaId,
      objectId,
      spaceId,
      how: "mend",
      from: substance(policy, target)!.step,
      to: "whole",
      by: stuff.objectId,
    } as const;
    const spent = alone ? undefined : remove(stuff.objectId);
    if (spent) return spent;
    if (!complete) {
      const damage = { ...target.damage, cause, step: "whole", mended: true, mass } as const;
      const { useCondition, ...rest } = get(objectId)!;
      replace({
        ...rest,
        ...(useCondition?.opened && { useCondition: { opened: true } }),
        ...(target.physics && { physics: { ...target.physics, mass } }),
        damage,
      });
      changes.push(change);
      return;
    }
    const thing = madeWhole(policy, target, cause);
    const made = { ...change, made: thing.objectId };
    state = claimsAfter(state, [made]);
    const gone = remove(objectId);
    if (gone) return gone;
    replace(thing);
    if (held) possessions = [...possessions, { ...held, objectId: thing.objectId }];
    mendedId = thing.objectId;
    changes.push(made);
    return undefined;
  }

  function use(visitor: DamageVisitor, action: Extract<DamageAct, { toolId: ObjectId }>) {
    const { toolId } = action;

    const resident =
      action.kind === "hit" &&
      policy.playerNeeds?.harmSteps?.blow &&
      isCharacter(get(action.targetId));
    const itself =
      action.kind === "mend" &&
      action.materialId === action.targetId &&
      !!rejoinable(get(action.targetId));
    const ids = [
      ...(action.kind === "strike" ? [] : [action.targetId]),
      toolId,
      ...(action.kind === "mend" && !itself ? [action.materialId] : []),
    ];
    if (new Set(ids).size !== ids.length) return refuse("same-object", "Choose different things.");
    const view = visitorInView(policy, current, visitor, spaceId);
    for (const id of ids) {
      if (
        !view?.has(id) ||
        isAsh(state, id) ||
        get(id)?.useCondition?.consumed ||
        isBorne(state, id)
      )
        return refuse("target-unreachable", "That is out of reach.");
      const denial = visitorTargetDenial(policy, state, spaceId, id, {
        personaId: visitor.personaId,
        senses: visitor.senses,
      });
      if (denial) return denial;
      if (protectedBody(get(id)!) && !(resident && id === action.targetId)) return body();
    }
    if (!view?.get(toolId)?.held) return refuse("not-held", "Carry the tool first.");
    const tool = get(toolId)!;
    const weight = substance(policy, tool);
    if (action.kind === "strike" || resident) {
      if (!weight) return refuse("no-matter", "The mass and material must be known.");
      if (!visitor.contact) return body();
      const actor = visitor.contact.actor;
      if (action.kind === "strike") {
        const targets = state.visitors?.filter(
          (b) => b.personaId === action.targetId && b.spaceId === spaceId && !b.needs?.diedBy,
        );
        if (
          action.targetId === personaId ||
          targets?.length !== 1 ||
          ("objectId" in actor
            ? !residentUses(policy, get(actor.objectId)!, "sight")
            : !visitorBodySenses(policy).includes("sight")) ||
          screenedByCover(state, spaceId, targets[0]!.coverId) ||
          visitorDark(policy, spaceId, state, visitor.senses)
        )
          return refuse("target-unreachable", "That player is out of reach.");
        contacts.push({ kind: "blow", actor, target: targets[0]!, toolId });
      } else contacts.push({ kind: "blow", actor, target: { objectId: action.targetId }, toolId });
      return wear(tool, weight);
    }
    const targetId = action.targetId;
    const target = get(targetId)!;
    const struck = substance(policy, target);
    const unknown = refuse("no-matter", "The mass and material must be known.");
    if (!weight || !struck) return unknown;
    if (
      (action.kind === "hit" && visitorItemById(policy, targetId)?.protected) ||
      sealed(policy, targetId, "condition")
    )
      return refuse("sealed", "That condition is final.");
    if (action.kind === "hit") {
      const denied = strain(target, blowSteps(weight, struck, policy.amounts), "blow", toolId);
      if (denied) return denied;
    } else {
      const stuff = get(action.materialId)!;
      const material = substance(policy, stuff);
      if (!material) return unknown;
      if (!itself && visitorItemById(policy, stuff.objectId)?.protected)
        return refuse("sealed", "That condition is final.");
      if (sealed(policy, targetId, "mass")) return refuse("sealed", "That mass is final.");
      if (children(state, stuff.objectId).length || stuff.resource?.quantity)
        return refuse("not-empty", "Empty it first.");
      const tie = policy.mobility?.ties?.find(
        (t) => t.objectId === stuff.objectId || t.to === stuff.objectId,
      );
      if (tie)
        return refuse("fastened", holdView(policy, current, visitor).tie(tie, stuff.objectId));
      const knows = visitorFact(policy, visitor.asked?.body ?? VISITOR_BODY_KIND, "mends");
      const whole = rejoinable(target);
      const sibling = !!whole && stuff.damage?.piece?.whole?.objectId === whole.objectId;
      const checkMend = (skills: readonly string[]) =>
        mendRefusal(
          sibling ? { ...struck, step: "cracked" } : struck,
          material,
          weight,
          skills,
          policy.amounts,
        );
      const denied = checkMend(Array.isArray(knows) ? knows : []);
      if (
        denied?.code === "no-know-how" &&
        otherBuild(policy, (candidate) => {
          const record = visitorFactRecord(candidate, VISITOR_BODY_KIND, "mends");
          return (
            !!record && !record.secret && Array.isArray(record.value) && !checkMend(record.value)
          );
        })
      )
        return refuse(
          denied.code,
          denied.reason + " Someone with a different build could mend it.",
        );
      if (denied) return refuse(denied.code, denied.reason);
      const mass = itself ? struck.mass : struck.mass + material.mass;
      if (!Number.isSafeInteger(mass)) return refuse("too-much", "That would weigh too much.");
      // Reassembly can replace the target itself. Only a separate piece is spent.
      if (!itself) affected.add(stuff.objectId);
      if (sibling) {
        const refused = rejoin(target, stuff, mass);
        if (refused) return refused;
      } else {
        const group = isGroup(policy, target);
        if (group && crowded(0, true))
          return refuse("world-full", "There is no room to set one apart.");
        const blocked = remove(stuff.objectId);
        if (blocked) return blocked;
        const now = get(targetId)!;
        const { useCondition, ...rest } = group ? apart(now) : now;
        const change = {
          cause,
          personaId,
          objectId: targetId,
          spaceId,
          how: "mend",
          from: struck.step,
          to: "whole",
          by: stuff.objectId,
          ...(group && { made: rest.objectId }),
        } as const;
        changes.push(change);
        state = claimsAfter(state, group ? [change] : []);
        if (group) replace(fewer(now));
        replace({
          ...rest,
          ...(useCondition?.opened && { useCondition: { opened: true } }),
          ...(rest.physics && { physics: { ...rest.physics, mass } }),
          damage: {
            ...damageFrom(rest),
            step: "whole",
            mended: true,
            mass,
          },
        });
      }
    }
    return wear(get(toolId)!, weight);
  }
  function wear(tool: WorldEntity, weight: NonNullable<ReturnType<typeof substance>>) {
    if (visitorItemById(policy, tool.objectId)?.protected) return;
    const uses = (tool.damage?.uses ?? 0) + 1;
    if (!Number.isSafeInteger(uses))
      return refuse("too-many-uses", "That tool has reached its use limit.");
    affected.add(tool.objectId);
    const worn = { ...tool, damage: { ...damageFrom(tool), uses } };
    replace(worn);
    return strain(worn, wearSteps(weight, uses, policy.amounts), "wear");
  }

  if (act.kind === "settle") {
    // The use already decided force. Break the original so a restoration
    // recovers its prior condition and the tool is not used a second time.
    const original = act.brokenId && get(act.brokenId);
    ({ state, possessions } = act.after);
    // A pack can give props strike physics alone. Only declared matter
    // and things made or damaged in play participate in physical breakage.
    if (
      original &&
      !original.useCondition?.broken &&
      get(original.objectId)?.useCondition?.broken &&
      !protectedBody(original) &&
      (original.made ||
        original.damage?.piece ||
        original.damage?.step ||
        (typeof visitorFact(policy, original.objectId, "mass") === "number" &&
          typeof visitorFact(policy, original.objectId, "material") === "string"))
    ) {
      const denied = strain(original, CONDITION_STEPS.length, "blow");
      if (denied) return denied;
    }
  } else if (act.kind === "exposure") {
    if (act.loss === "water" && !act.absent.has(act.root.objectId)) {
      const matter = substance(policy, act.root);
      if (matter && !sealed(policy, act.root.objectId, "condition")) {
        const denied = wear(act.root, matter);
        if (denied) return denied;
      }
    }
  } else if (!visitor) {
    return refuse("missing-visitor", "This act needs a visitor.");
  } else if ("toolId" in act) {
    const denied = use(visitor, act);
    if (denied) return denied;
  } else {
    const moved = movement ?? decideVisitorMobility(policy, current, visitor, act);
    if (!moved.ok) return moved;
    ({ state, possessions } = moved);
    if (act.kind === "drop" || act.kind === "placeInContainer") {
      const thing = get(act.kind === "drop" ? act.objectId : act.containerId)!;
      const matter =
        !isAsh(state, thing.objectId) && substance(policy, thing, act.kind === "placeInContainer");
      if (matter) {
        if (act.kind === "drop" && visitor.contact && policy.playerNeeds?.harmSteps?.fall)
          contacts.push({
            kind: "fall",
            actor: visitor.contact.actor,
            objectId: thing.objectId,
            spaceId,
          });
        const load = () =>
          children(state, thing.objectId).reduce(
            (sum, t) => sum + loadOf(policy, state, t),
            storedMass(policy, thing),
          );
        const denied =
          act.kind === "drop"
            ? strain(thing, fallSteps(matter, policy.amounts), "fall")
            : strain(thing, loadSteps(matter, load(), policy.amounts), "load", act.objectId);
        if (denied) return denied;
      }
    }
  }
  state = locateSupports(current.state, state);
  const ordered = settlingOrder(state.structure ?? []);
  const held = new Set<string>(possessions.map((p) => p.objectId));
  const loose = new Set(state.structure?.filter((p) => p.build && !p.standingAt).map((p) => p.id));
  if (visitor) for (const id of driftingSupports(state, policy)) loose.add(id);
  const standing = (id: string) => {
    if (loose.has(id) || isAsh(state, id) || (act.kind === "exposure" && act.absent.has(id)))
      return false;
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
  const mass = (id: string) => loadOf(policy, state, get(id)!);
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
      (act.kind === "exposure" && losses.has(act.root.objectId)
        ? act.root.objectId
        : losses.values().next().value);
    const { on, at } = landing(ordered, part.id, standing);
    // Follow a part already down to where it landed. A removed post instead leaves its standing place.
    const place = on
      ? get(on)!
      : get(at)?.damage?.fallen
        ? get(at)!
        : (state.structure?.find((p) => p.id === at)?.standingAt ?? falling);
    const position = { spaceId: place.spaceId, pose: place.pose };
    affected.add(part.id);
    for (const child of contents) affected.add(child.objectId);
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
      { ...falling, ...position, damage: { ...damageFrom(falling), fallen: cause } },
      ...contents.map((t) => ({ ...t, ...position })),
    );
    if (place.spaceId !== falling.spaceId) {
      const left = new Set([falling, ...contents].map(({ objectId }) => objectId as string));
      state = withoutChoicesOf(state, left);
    }
    if (criticalHealth !== undefined && policy.playerNeeds?.harmSteps?.collapse)
      contacts.push({
        kind: "collapse",
        ...(visitor?.contact && { actor: visitor.contact.actor }),
        objectId: falling.objectId,
        spaceId: place.spaceId,
      });
    if (on) {
      affected.add(on);
      const below = get(on)!;
      if (protectedBody(below)) return body();
      const tool = substance(policy, falling);
      const target = substance(policy, below);
      if (tool && target) {
        const blow = { ...tool, mass: loadOf(policy, state, falling) };
        const denied = strain(below, blowSteps(blow, target, policy.amounts), "blow", part.id);
        if (denied) return denied;
      }
    }
  }
  if (visitor) {
    const denied =
      damageDenial(
        policy,
        current.state,
        visitor,
        affected,
        changes.filter((change) => change.to === "fallen").map((change) => change.objectId),
      ) ??
      fireDenial(policy, current.state, visitor, (alight) =>
        additionalLosses(policy, current, { state, possessions }, cause, alight),
      );
    if (denied) return denied;
  }
  if (visitor && act.kind === "mend" && policy.carrying) {
    const live = withDamage(policy, state);
    if (!canCarry(live, { state, possessions }, visitor.personaId))
      return refuse("too-much", "That would be too much to carry.");
    let parent = get(mendedId ?? act.targetId)?.containment?.containerId;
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
  const injuries: HarmChange[] = [];
  if (criticalHealth !== undefined) {
    for (const contact of contacts) {
      const result = settleHarm(state, policy, contact, cause, criticalHealth);
      if (!result.ok) return result;
      state = result.state;
      injuries.push(...result.changes);
    }
  }
  const effects: DamageEffects<P> = {
    ...(criticalHealth !== undefined &&
      injuries.length && {
        harm: { changes: injuries, criticalHealth },
      }),
    changes,
    removed,
    pieces,
    revised: fields,
    ...(wrecks.length && { losses: wrecks }),
  };
  state = finishDamage(current.state, bracesAfter(current.state, state), effects);
  return { ok: true, state, possessions, changes, effects, affected } as const;
}

/** Fire may remove the last remaining brace later. Simulate both futures without
 * committing either, so an unrelated act is never charged for an inevitable fall.
 * Exposure has no visitor and therefore cannot start another forecast. */
function additionalLosses(
  policy: InstalledMap,
  before: MobilityState,
  after: MobilityState,
  cause: EventId,
  alight: readonly string[],
): { affected: string[]; falling: string[] } {
  const none = { affected: [], falling: [] };
  const absent = new Set(alight);
  const first = absent.values().next().value;
  const root = first && findEntity(before.state.entities, first);
  if (!root) return none;
  const future = settleExposure(policy, after, root, cause, "fire", absent);
  if (!future.ok || !future.affected.size) return none;
  const prior = settleExposure(policy, before, root, cause, "fire", absent);
  const affected = [...future.affected].filter((id) => !prior.ok || !prior.affected.has(id));
  const falling = future.changes
    .filter((c) => c.to === "fallen" && affected.includes(c.objectId))
    .map((c) => c.objectId);
  return { affected, falling };
}

export interface DamageLight extends BodyLimits {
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
            : !visitorDark(map, spaceId, at, sensesOf(visitorsOf(at), undefined)),
        ...("originLit" in map
          ? { withoutSight: map.withoutSight, withoutHearing: map.withoutHearing }
          : bodyLimits(map, at)),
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
