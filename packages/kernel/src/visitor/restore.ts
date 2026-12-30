// package-export: *

import type { EventId, ObjectId, WorldPersonaId } from "@clockgrove/contracts";
import {
  bracesAfter,
  dividedClaims,
  entitiesInside,
  findEntity,
  hasCharacter,
  isBorne,
  type OutstandingBreak,
  placedMaterials,
  severTies,
  trackBreaks,
  type VisitorIdentity,
  visitorKey,
  WORLD_MAX_THINGS,
  type WorldClaim,
  type WorldEntity,
  type WorldState,
  withClaims,
  withContents,
  withEntities,
  withoutChoicesOf,
  withoutLiftsOf,
  withoutMaterials,
  withoutThing,
  withResourceQuantity,
} from "@clockgrove/domain";
import { holdersOf, nextFall, settlingOrder } from "../structures.js";
import { MADE_AMOUNTS_MAX, madeInWorld } from "../world/amount-rules.js";
import { thingsInWorld } from "../world/executing.js";
import { gestatingCount } from "../world/things.js";
import { driftingSupports } from "../world/waters.js";
import { withAmounts } from "./amounts.js";
import { isAsh } from "./ash.js";
import { bankPlacement } from "./banking.js";
import { loadOf, substance, withDamage } from "./damage-matter.js";
import type { VisitorObserver } from "./knowledge.js";
import { visitorRoomSight } from "./light.js";
import type { CarryingMap } from "./loads.js";
import { fitDenial, isAmount } from "./loads.js";
import type { InstalledMap, MobilityState } from "./possessions.js";
import { visitorInView } from "./reach.js";
import { knownVisitorItem, nameReading, visitorItemById } from "./things.js";

/** The menu and the locked command must agree on what a visitor can name. */
export function restoreTargets(
  policy: CarryingMap,
  current: MobilityState,
  who: VisitorObserver & VisitorIdentity,
  spaceId: string,
) {
  const { state } = current;
  const targets = new Map<
    string,
    { id: ObjectId; name: string; loss?: OutstandingBreak } & ReturnType<typeof nameReading>
  >();
  if (
    policy.allowRestore === false ||
    !visitorRoomSight(policy, spaceId, state, who.senses).visible
  )
    return targets;
  const shown = (id: string) => {
    const item = visitorItemById(policy, id);
    return item && knownVisitorItem(policy, who, item);
  };
  const view = visitorInView(policy, current, who, spaceId);
  if (!view) return targets;
  const remains = new Map<string, ObjectId>();
  for (const { entity } of view.values()) {
    const { objectId: id, damage } = entity;
    if (damage?.piece) {
      const piece = damage.piece;
      remains.set(piece.whole?.objectId ?? piece.origin ?? piece.from, id);
    }
    if (
      damage?.fallen ||
      isAsh(state, id) ||
      (brokenInPlace(policy, entity) && !hasCharacter(entity))
    ) {
      const item = shown(id);
      if (item) targets.set(item.id, { id, name: item.name, ...nameReading(item) });
    }
  }
  // Rebuild absent heaps separately so they never appear in a look or displace live pieces.
  const lost =
    state.breaks &&
    withAmounts(policy, policy.amounts, {
      entities: state.breaks.map(({ thing }) => thing),
    });
  const key = visitorKey(who);
  for (const loss of state.breaks ?? []) {
    if (loss.thing.spaceId !== spaceId) continue;
    const id = loss.thing.objectId;
    const piece = remains.get(id) ?? loss.pieces.find((p) => view.has(p));
    if (!piece && !loss.seenBy?.includes(key)) continue;
    const description =
      visitorItemById(policy, loss.source) ??
      (lost && (visitorItemById(lost, loss.source) ?? visitorItemById(lost, id)));
    const item = description && knownVisitorItem(policy, who, description);
    if (!item) continue;
    const choice = { id, name: item.name, ...nameReading(item), loss };
    targets.set(item.id, choice);
    for (const p of loss.pieces) {
      const fragment = view.has(p) && shown(p);
      if (fragment) targets.set(fragment.id, choice);
    }
  }
  return targets;
}

/** A use broke it where it stands, as it has no matter for pieces. A torn page stays torn. */
function brokenInPlace(policy: CarryingMap, { objectId, useCondition }: WorldEntity) {
  return !!useCondition?.broken && !visitorItemById(policy, objectId)?.media;
}

interface Attachments {
  readonly bindings?: NonNullable<WorldState["assetBindings"]>;
  readonly links?: NonNullable<WorldState["structuralRelationships"]>;
}

/** Captured at impact, including when only one unit of source broke. */
export type BreakLoss = OutstandingBreak;

export interface RestoreEffect extends Attachments {
  readonly cause: EventId;
  readonly personaId: WorldPersonaId;
  readonly from: "broken" | "ash" | "fallen";
  readonly lostAt?: string;
  readonly severedTies?: readonly string[];
  readonly thing: WorldEntity;
  readonly removed: readonly ObjectId[];
  readonly material?: NonNullable<OutstandingBreak["material"]>;
  readonly claim?: WorldClaim;
}

function clearPieces(state: WorldState, removed: readonly ObjectId[]) {
  for (const id of removed) state = withoutThing(state, id);
  return state;
}

/** Apply only the recorded outcome. No pack, history search or permission check on replay. */
export function replayRestore(before: WorldState, effect: RestoreEffect): WorldState {
  const { thing, removed, claim, from } = effect;
  const { objectId, spaceId, pose } = thing;
  let state = clearPieces(before, removed);
  if (effect.severedTies) state = severTies(state, effect.severedTies);
  if (claim) {
    // Reinsert in canonical order, without starting the clock again.
    state = withClaims(state, dividedClaims([...(state.claims ?? []), claim], claim.id, claim.id));
  }
  if (effect.bindings)
    state = {
      ...state,
      assetBindings: [...(state.assetBindings ?? []), ...effect.bindings].sort((a, b) =>
        a.bindingId < b.bindingId ? -1 : 1,
      ),
    };
  if (effect.links)
    state = {
      ...state,
      structuralRelationships: [...(state.structuralRelationships ?? []), ...effect.links].sort(
        (a, b) => (a.id < b.id ? -1 : 1),
      ),
    };
  if (state.elements) {
    const elements = state.elements;
    let fuels = elements.fuels;
    const things = { ...elements.things };
    if (effect.material) {
      const { fuel, reading } = effect.material;
      fuels = [...fuels, fuel];
      things[objectId] =
        reading.heat === "burning"
          ? { wetness: reading.wetness, heat: reading.was ?? "cold" }
          : reading;
    }
    if (from === "ash") things[objectId] = { heat: "cold", wetness: "dry" };
    state = withoutMaterials(
      { ...state, elements: { ...elements, things, fuels } },
      new Set(removed),
    );
    state = placedMaterials(state, new Set([objectId]), "persona:" + effect.personaId);
  }
  const updates = new Map<string, WorldEntity>([[objectId, thing]]);
  const moved = new Set<string>();
  if (from === "ash") {
    for (const id of entitiesInside(state.entities, objectId)) {
      const child = findEntity(state.entities, id)!;
      const { containerId: _, ...containment } = child.containment!;
      updates.set(id, { ...child, containment, pose, spaceId });
    }
  }
  if (from === "fallen") {
    state = withoutLiftsOf(state, { objectId });
    for (const id of withContents(state.entities, [objectId])) {
      const original = findEntity(state.entities, id)!;
      if (original.spaceId !== spaceId) moved.add(id);
      if (id !== objectId) updates.set(id, { ...original, spaceId, pose });
    }
  }
  const after = { ...state, entities: withEntities(state.entities, updates) };
  return trackBreaks(bracesAfter(before, withoutChoicesOf(after, moved)));
}

function placement(policy: InstalledMap, current: MobilityState, original: WorldEntity) {
  const { heldBy: _, containment, ...rest } = original;
  if (!containment?.containerId) return { ...rest, ...(containment && { containment }) };
  const { containerId, ...loose } = containment;
  const ground = { ...rest, containment: loose };
  const { state, possessions } = current;
  const box = findEntity(state.entities, containerId);
  if (
    !box?.containment ||
    [...entitiesInside(state.entities, containerId)].length >= box.containment.capacity
  )
    return ground;
  for (let at: WorldEntity | undefined = box; at; ) {
    const id = at.objectId;
    if (
      at.spaceId !== original.spaceId ||
      at.heldBy ||
      hasCharacter(at) ||
      isBorne(state, id) ||
      possessions.some((p) => p.objectId === id) ||
      isAsh(state, id) ||
      at.useCondition?.consumed ||
      at.useCondition?.broken ||
      (at.lifecycle && at.lifecycle.status !== "active")
    )
      return ground;
    const parent: ObjectId | undefined = at.containment?.containerId;
    at = parent ? findEntity(state.entities, parent) : undefined;
  }
  if (policy.carrying) {
    const candidate = {
      ...state,
      entities: withEntities(state.entities, [[original.objectId, ground]]),
    };
    if (fitDenial(withDamage(policy, candidate), candidate, original.objectId, containerId))
      return ground;
  }
  return { ...rest, containment };
}

const no = (code: string, reason: string) => ({ ok: false, code, reason }) as const;

/** The caller supplies a still outstanding journal loss, never a client-supplied preimage. */
export function decideRestore(
  policy: InstalledMap,
  current: MobilityState,
  personaId: WorldPersonaId,
  objectId: ObjectId,
  cause: EventId,
  loss?: BreakLoss,
  elsewhere: readonly WorldEntity[] = [],
) {
  const { state, possessions } = current;
  const live = findEntity(state.entities, objectId);
  const unavailable = no("not-lost", "There is nothing to restore.");
  let effect: RestoreEffect;
  if (!live) {
    if (!loss || loss.thing.objectId !== objectId || hasCharacter(loss.thing)) return unavailable;
    // The initiating record can precede exposure settlement. Its matching loss has the readings at impact.
    const material =
      state.breaks?.find((b) => b.thing.objectId === objectId && b.cause === loss.cause)
        ?.material ?? loss.material;
    const roots = new Set<string>(loss.pieces);
    const fragment = (t: WorldEntity) => {
      const part = t.damage?.piece;
      return (
        part &&
        ((roots.has(t.objectId) && part.from === objectId) ||
          roots.has(part.from) ||
          (part.whole?.objectId ?? part.origin) === objectId)
      );
    };
    if (elsewhere.some((t) => t.objectId === objectId || fragment(t)))
      return no("not-lost", "The pieces cannot all be gathered here.");
    const remains = state.entities.filter(fragment);
    const removed = remains.map((t) => t.objectId);
    if (
      thingsInWorld(state) + gestatingCount(state) - removed.length >= WORLD_MAX_THINGS ||
      (loss.thing.made && madeInWorld(state) >= MADE_AMOUNTS_MAX)
    )
      return no("world-full", "There is no room to put it back.");
    // Each break passes the remaining stores to just one new fragment.
    let original = loss.thing;
    if (original.resource && !isAmount(policy, original)) {
      const { kind } = original.resource;
      const stores = remains.find((t) => t.resource?.kind === kind)?.resource;
      original = {
        ...original,
        resource: withResourceQuantity(original.resource, stores?.quantity ?? 0),
      };
    }
    const cleared = clearPieces(state, removed);
    const bindings = loss.bindings?.filter(
      (b) => !cleared.assetBindings?.some((a) => a.bindingId === b.bindingId),
    );
    const present = (id: string) => id === objectId || !!findEntity(cleared.entities, id);
    const links = loss.links?.filter(
      (r) =>
        present(r.fromId) &&
        present(r.toId) &&
        !cleared.structuralRelationships?.some((a) => a.id === r.id),
    );
    const expired = loss.claim && loss.claim.deadline <= state.simulationTime;
    if (expired)
      original = {
        ...original,
        ownership: { owner: null, by: "lapse", since: state.simulationTime },
      };
    const thing = placement(policy, { ...current, state: cleared }, original);
    effect = {
      cause,
      personaId,
      from: "broken",
      lostAt: loss.cause,
      ...(material && { material }),
      thing,
      removed,
      ...(bindings?.length && { bindings }),
      ...(links?.length && { links }),
      ...(loss.claim && !expired && { claim: { ...loss.claim, id: objectId } }),
    };
  } else if (
    hasCharacter(live) ||
    live.containment?.kind === "persona-inventory" ||
    bankPlacement(policy, objectId, live.containment?.containerId)
  ) {
    return unavailable;
  } else if (isAsh(state, objectId)) {
    // Restoring ash spills the container's entire contents.
    for (const id of entitiesInside(state.entities, objectId))
      if (bankPlacement(policy, id, objectId)) return unavailable;
    const { burning: _, light: _light, damage, ...rest } = live;
    const step = substance(policy, live)?.step ?? "whole";
    const thing = {
      ...rest,
      ...(live.resource &&
        !isAmount(policy, live) && { resource: withResourceQuantity(live.resource, 0) }),
      damage: { ...(step !== "broken" && { step }), ...damage, cause },
    };
    effect = { cause, personaId, from: "ash", thing, removed: [] };
  } else if (brokenInPlace(policy, live)) {
    const { useCondition, ...rest } = live;
    const { was, damageEventId } = useCondition!;
    effect = {
      cause,
      personaId,
      from: "broken",
      ...(damageEventId && { lostAt: damageEventId }),
      thing: { ...rest, ...(was && { useCondition: was }) },
      removed: [],
    };
  } else if (live.damage?.fallen) {
    const site = state.structure?.find((p) => p.id === objectId)?.standingAt;
    if (!site) return no("missing-site", "The standing place is missing.");
    const { heldBy: _, containment, ...rest } = live;
    const { containerId: _box, ...loose } = containment ?? { kind: "object", capacity: 1 };
    const { fallen, ...damage } = live.damage;
    if (live.useCondition?.broken || live.useCondition?.consumed)
      return no("broken-part", "Repair the fallen part first.");
    const thing = {
      ...rest,
      ...(containment && { containment: loose }),
      pose: site.pose,
      spaceId: site.spaceId,
      damage: { ...damage, cause },
    };
    effect = { cause, personaId, from: "fallen", lostAt: fallen, thing, removed: [] };
  } else return unavailable;

  // Worlds without material integration have no compiled ties at the time of removal.
  if (effect.from !== "fallen") {
    const severedTies = policy.fastenings?.flatMap(({ id, on, to }) =>
      to &&
      "entityId" in on &&
      (on.entityId === objectId || to === objectId) &&
      state.fastenings?.latches[id] !== "broken"
        ? [id]
        : [],
    );
    if (severedTies?.length) effect = { ...effect, severedTies };
  }
  const after = replayRestore(state, effect);
  const gone = new Set(effect.removed);
  if (effect.from === "fallen") gone.add(objectId);
  const remaining = possessions.filter((p) => !gone.has(p.objectId));
  const ordered = settlingOrder(after.structure ?? []);
  if (ordered.some((part) => part.id === objectId)) {
    const held = new Set<string>(remaining.map((p) => p.objectId));
    const loose = new Set(
      after.structure?.filter((p) => p.build && !p.standingAt).map((p) => p.id),
    );
    for (const id of driftingSupports(after, policy)) loose.add(id);
    const standing = (id: string) => {
      const t = findEntity(after.entities, id);
      return (
        !!t &&
        !loose.has(id) &&
        !held.has(id) &&
        !t.heldBy &&
        !t.damage?.fallen &&
        !t.containment?.containerId &&
        !isBorne(after, id) &&
        !t.useCondition?.broken &&
        !t.useCondition?.consumed &&
        !isAsh(after, id)
      );
    };
    const fall = nextFall(ordered, standing, (id) =>
      loadOf(policy, after, findEntity(after.entities, id)!),
    );
    if (fall) {
      const supports = [...fall.restsOn, ...fall.joinedTo];
      if (supports.length && !holdersOf(fall, standing).length)
        return {
          ...no("missing-support", "A standing support is missing. Put it back first."),
          supports,
        };
      return {
        ...no("overloaded", "A support cannot bear the weight. Add support or lighten the load."),
        supports: [fall.id],
      };
    }
  }
  return {
    ok: true,
    state: after,
    possessions: remaining,
    effect,
  } as const;
}
