// package-export: *
import type { EventId, ObjectId, WorldPersonaId } from "@clockgrove/contracts";
import {
  bracesAfter,
  dividedClaims,
  entitiesInside,
  findEntity,
  hasCharacter,
  isBorne,
  WORLD_MAX_THINGS,
  type WorldClaim,
  type WorldEntity,
  type WorldState,
  withClaims,
  withContents,
  withEntities,
  withoutChoicesOf,
  withoutThing,
} from "@clockgrove/domain";
import { holdersOf, nextFall, settlingOrder } from "../structures.js";
import { MADE_AMOUNTS_MAX, madeInWorld } from "../world/amount-rules.js";
import { thingsInWorld } from "../world/executing.js";
import { gestatingCount } from "../world/things.js";
import { loadOf, withDamage } from "./damage-matter.js";
import { fitDenial } from "./loads.js";
import type { InstalledMap, MobilityState } from "./possessions.js";

/** Captured at impact, including when only one unit of source broke. */
export interface BreakLoss {
  readonly cause: EventId;
  readonly source: ObjectId;
  readonly thing: WorldEntity;
  readonly pieces: readonly ObjectId[];
  readonly claim?: WorldClaim;
}

export interface RestoreEffect {
  readonly cause: EventId;
  readonly personaId: WorldPersonaId;
  readonly from: "broken" | "ash" | "fallen";
  readonly lostAt?: string;
  readonly thing: WorldEntity;
  readonly removed: readonly ObjectId[];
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
  if (claim) {
    // Reinsert in canonical order, without starting the clock again.
    state = withClaims(state, dividedClaims([...(state.claims ?? []), claim], claim.id, claim.id));
  }
  if (from === "ash" && state.elements) {
    const { elements } = state;
    state = {
      ...state,
      elements: {
        ...elements,
        things: { ...elements.things, [objectId]: { heat: "cold", wetness: "dry" } },
      },
    };
  }
  const updates = new Map<string, WorldEntity>([[objectId, thing]]);
  const moved = new Set<string>();
  if (from === "fallen") {
    for (const id of withContents(state.entities, [objectId])) {
      const original = findEntity(state.entities, id)!;
      if (original.spaceId !== spaceId) moved.add(id);
      if (id !== objectId) updates.set(id, { ...original, spaceId, pose });
    }
  }
  const after = { ...state, entities: withEntities(state.entities, updates) };
  return bracesAfter(before, withoutChoicesOf(after, moved));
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
      state.elements?.things[id]?.ash ||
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
) {
  const { state, possessions } = current;
  const live = findEntity(state.entities, objectId);
  const unavailable = no("not-lost", "There is nothing to restore.");
  let effect: RestoreEffect;
  if (!live) {
    if (!loss || loss.thing.objectId !== objectId || hasCharacter(loss.thing)) return unavailable;
    const roots = new Set<string>(loss.pieces);
    const removed = state.entities
      .filter((t) => {
        const part = t.damage?.piece;
        return (
          part &&
          ((roots.has(t.objectId) && part.from === objectId) ||
            roots.has(part.from) ||
            part.origin === objectId)
        );
      })
      .map((t) => t.objectId);
    if (
      thingsInWorld(state) + gestatingCount(state) - removed.length >= WORLD_MAX_THINGS ||
      (loss.thing.made && madeInWorld(state) >= MADE_AMOUNTS_MAX)
    )
      return no("world-full", "There is no room to put it back.");
    const cleared = clearPieces(state, removed);
    const { ownership, ...unowned } = loss.thing;
    const expired = loss.claim && loss.claim.deadline <= state.simulationTime;
    const thing = placement(policy, { ...current, state: cleared }, expired ? unowned : loss.thing);
    effect = {
      cause,
      personaId,
      from: "broken",
      lostAt: loss.cause,
      thing,
      removed,
      ...(loss.claim && !expired && { claim: { ...loss.claim, id: objectId } }),
    };
  } else if (hasCharacter(live) || live.containment?.kind === "persona-inventory") {
    return unavailable;
  } else if (state.elements?.things[objectId]?.ash) {
    const { burning: _, useCondition, damage, ...rest } = live;
    const thing = {
      ...rest,
      damage: { cause, step: "whole" as const, ...(damage?.fallen && { fallen: damage.fallen }) },
    };
    effect = { cause, personaId, from: "ash", thing, removed: [] };
  } else if (live.damage?.fallen) {
    const site = state.structure?.find((p) => p.id === objectId)?.standingAt;
    if (!site) return no("missing-site", "The standing place is missing.");
    if (
      live.heldBy ||
      live.containment?.containerId ||
      isBorne(state, objectId) ||
      possessions.some((p) => p.objectId === objectId)
    )
      return no("held", "Set the fallen part down first.");
    const { fallen, ...damage } = live.damage;
    const thing = { ...live, ...site, damage: { ...damage, cause } };
    effect = { cause, personaId, from: "fallen", lostAt: fallen, thing, removed: [] };
  } else return unavailable;

  const after = replayRestore(state, effect);
  const ordered = settlingOrder(after.structure ?? []);
  if (ordered.some((part) => part.id === objectId)) {
    const held = new Set<string>(possessions.map((p) => p.objectId));
    const loose = new Set(ordered.filter((p) => p.build && !p.standingAt).map((p) => p.id));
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
        !after.elements?.things[id]?.ash
      );
    };
    const fall = nextFall(ordered, standing, (id) =>
      loadOf(policy, findEntity(after.entities, id)!),
    );
    if (fall) {
      const supports = [...fall.restsOn, ...fall.joinedTo];
      if (supports.length && !holdersOf(fall, standing).length)
        return no("missing-support", "A standing support is missing. Put it back first.");
      return no("overloaded", "A support cannot bear the weight. Add support or lighten the load.");
    }
  }
  const gone = new Set(effect.removed);
  return {
    ok: true,
    state: after,
    possessions: possessions.filter((p) => !gone.has(p.objectId)),
    effect,
  } as const;
}
