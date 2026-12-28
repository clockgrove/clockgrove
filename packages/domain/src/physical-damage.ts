// package-export: *
import type { EventId, ObjectId } from "@clockgrove/contracts";
import type { WorldClaim } from "./claims.js";
import { dividedClaims, withClaims } from "./claims.js";
import {
  spillContents,
  type ThingElements,
  type WorldElements,
  withoutMaterials,
} from "./elements.js";
import { findEntity, withEntities } from "./entity-list.js";
import { bracesAfter } from "./fastenings.js";
import { type HarmChange, replayHarm } from "./harm.js";
import { withoutChoicesOf, withoutThing } from "./without-thing.js";
import type { WorldEntity, WorldState } from "./world.js";

export interface OutstandingBreak {
  readonly cause: EventId;
  readonly source: ObjectId;
  readonly material?: {
    readonly fuel: WorldElements["fuels"][number];
    readonly reading: ThingElements;
  };
  readonly seenBy?: readonly string[];
  readonly thing: WorldEntity;
  readonly pieces: readonly ObjectId[];
  readonly claim?: WorldClaim;
  readonly bindings?: NonNullable<WorldState["assetBindings"]>;
  readonly links?: NonNullable<WorldState["structuralRelationships"]>;
}

/** A unit can break repeatedly, but only its last unreturned loss is outstanding. */
export function trackBreaks(state: WorldState, losses: readonly OutstandingBreak[] = []) {
  if (!state.breaks && !losses.length) return state;
  const { breaks = [], ...rest } = state;
  const pending = new Map(breaks.map((loss) => [loss.thing.objectId, loss]));
  for (const loss of losses) {
    pending.delete(loss.thing.objectId);
    pending.set(loss.thing.objectId, loss);
  }
  for (const id of pending.keys()) if (findEntity(state.entities, id)) pending.delete(id);
  // Reassembling a whole also retires missing fragments of that whole.
  for (const [id, { thing }] of pending) {
    const piece = thing.damage?.piece;
    if (piece && findEntity(state.entities, piece.whole?.objectId ?? piece.origin ?? piece.from))
      pending.delete(id);
  }
  if (!losses.length && pending.size === breaks.length) return state;
  return pending.size ? { ...rest, breaks: [...pending.values()] } : rest;
}

/** Only the physical changes a reducer needs, independent of who moved the thing. */
export interface PhysicalDamage {
  readonly losses?: readonly OutstandingBreak[];
  readonly harm?: { readonly changes: readonly HarmChange[]; readonly criticalHealth: number };
  readonly changes: readonly {
    readonly objectId: ObjectId;
    readonly made?: ObjectId;
    readonly personaId?: string | undefined;
    readonly spaceId?: string;
    readonly pieces?: readonly ObjectId[];
  }[];
  readonly revised: readonly ReturnType<typeof physicalFields>[];
  readonly pieces: readonly WorldEntity[];
  readonly removed: readonly ObjectId[];
}

/** The world's claims once what each change left is held by the claim on what it came of. */
export function claimsAfterDamage(state: WorldState, changes: PhysicalDamage["changes"]) {
  if (!state.claims) return state;
  let claims = state.claims;
  for (const { objectId, pieces = [], made } of changes)
    for (const part of made ? [...pieces, made] : pieces)
      claims = dividedClaims(claims, objectId, part);
  return withClaims(state, claims);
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

export function physicalFields(thing: WorldEntity) {
  const { objectId, spaceId, pose, damage, containment, physics, resource, useCondition } = thing;
  return {
    objectId,
    spaceId,
    pose,
    ...(damage && { damage }),
    ...(containment && { containment }),
    ...(physics && { physics }),
    ...(resource && { resource }),
    ...(useCondition && { useCondition }),
  };
}

/** Apply after the physical delta, including on replay after an exposure interval.
 * Read the material at impact, never the earlier forecast of a support loss. */
export function finishDamage(
  before: WorldState,
  state: WorldState,
  effects: PhysicalDamage,
): WorldState {
  const { changes, removed, losses = [] } = effects;
  if (!state.elements || (!removed.length && !changes.some((c) => c.made || c.pieces)))
    return trackBreaks(state, losses);
  const places = new Map(changes.filter((c) => c.pieces).map((c) => [c.objectId, c.spaceId]));
  for (const id of removed) {
    const at = places.get(id) ?? findEntity(before.entities, id)?.spaceId;
    if (at) state = spillContents(state, id, at);
  }
  const elements = state.elements!;
  const fuels = new Map(elements.fuels.map((f) => [f.id, f]));
  const things = { ...elements.things };
  const pending = new Map(state.breaks?.map((loss) => [loss.thing.objectId, loss.material]));
  for (const { objectId, personaId, pieces, made } of changes) {
    const fuel = fuels.get(objectId);
    const reading = things[objectId];
    if (!fuel || !reading || (!pieces && !made)) continue;
    const { capacity: _, ...solid } = fuel;
    const { holds: _holds, amount: _amount, ...matter } = reading;
    const placement = personaId ? { placedBy: "persona:" + personaId } : {};
    for (const id of pieces ?? []) {
      fuels.set(id, { ...solid, id, ...placement });
      things[id] = matter;
    }
    if (made) {
      fuels.set(made, { ...(pending.get(made)?.fuel ?? solid), id: made, ...placement });
      things[made] = matter;
    }
  }
  const captured = losses.map((loss) => {
    const fuel = fuels.get(loss.source);
    const reading = things[loss.source];
    if (!fuel || !reading) return loss;
    const { holds: _, amount: __, ...empty } = reading;
    return { ...loss, material: { fuel: { ...fuel, id: loss.thing.objectId }, reading: empty } };
  });
  const tracked = trackBreaks(
    { ...state, elements: { ...elements, fuels: [...fuels.values()], things } },
    captured,
  );
  return withoutMaterials(tracked, new Set(removed));
}

export function replayPhysicalDamage(
  before: WorldState,
  state: WorldState,
  effects: PhysicalDamage,
) {
  state = claimsAfterDamage(state, effects.changes);
  for (const id of effects.removed) state = withoutThing(state, id);
  const left = effects.revised.filter(
    ({ objectId, spaceId }) => findEntity(state.entities, objectId)!.spaceId !== spaceId,
  );
  const updates = effects.revised.map((fields) => {
    const { useCondition: _, ...thing } = findEntity(state.entities, fields.objectId)!;
    return [fields.objectId, { ...thing, ...fields }] as const;
  });
  const entities = withEntities(state.entities, [
    ...updates,
    ...effects.pieces.map((t) => [t.objectId, t] as const),
  ]);
  const gone = new Set<string>(left.map(({ objectId }) => objectId));
  const settled = locateSupports(before, withoutChoicesOf({ ...state, entities }, gone));
  const after = finishDamage(before, bracesAfter(before, settled), effects);
  return effects.harm
    ? replayHarm(after, effects.harm.changes, effects.harm.criticalHealth)
    : after;
}
