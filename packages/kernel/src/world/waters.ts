import {
  amountKind,
  findEntity,
  hasCharacter,
  isBorne,
  sameCoordinates,
  solidEnd,
  type WorldBehaviorPolicy,
  type WorldElements,
  type WorldState,
  withWaterBodies,
} from "@clockgrove/domain";
import { ashMass } from "../elements.js";
import { active, containmentPath, entitiesById } from "./things.js";

function fastened(state: WorldState, id: string, initial: boolean) {
  const latches = state.fastenings?.latches;
  return latches && Object.hasOwn(latches, id) ? latches[id] === "fastened" : initial;
}

export function advanceWaters(state: WorldState, elements: WorldElements) {
  if (!elements.waters) return elements;
  return withWaterBodies(
    elements,
    elements.waters.map((body) => {
      if (body.phase + 1 < body.every) return body;
      const { driver } = body;
      const rising =
        typeof driver === "object"
          ? !fastened(state, driver.fasteningId, driver.fastened)
          : driver === "rain"
            ? state.weather.rainIntensity > 0
            : driver === "rise";
      return {
        ...body,
        level: Math.max(0, Math.min(body.levels.length - 1, body.level + (rising ? 1 : -1))),
      };
    }),
  );
}

/** A loose root carries its contents at the surface. Recompute after loading or moving it. */
export function floatingLevels(state: WorldState, policy: Pick<WorldBehaviorPolicy, "amounts">) {
  const elements = state.elements;
  if (!elements?.waters) return;
  const levels = new Map(elements.waters.map((b) => [b.spaceId, b.level]));
  const masses = new Map(elements.masses);
  const entities = entitiesById(state.entities);
  // A tie within the same load moves with it. A tie across loads restrains both ends.
  const tied = new Set<string>();
  for (const tie of elements.ties ?? []) {
    if (
      !solidEnd(state, tie.objectId) ||
      !solidEnd(state, tie.to) ||
      !fastened(state, tie.id, tie.fastened)
    )
      continue;
    const from = containmentPath(entities, tie.objectId).at(-1)!;
    const to = containmentPath(entities, tie.to).at(-1)!;
    if (from !== to) tied.add(from).add(to);
  }
  const loads = new Map<string, number>();
  for (const entity of state.entities) {
    if (!active(entity)) continue;
    const { objectId: id, resource } = entity;
    if (!entity.containment?.containerId && !resource && !elements.things[id]?.amount) continue;
    const root = containmentPath(entities, id).at(-1)!;
    const kind = amountKind(policy, resource?.kind);
    // A thing that is its units weighs what they do, and nothing besides (`isAmount`).
    const units = kind && !entity.damage?.piece && (entity.made || !masses.has(id));
    let load = 0;
    if (root !== id && !units)
      load = entity.damage?.mass ?? masses.get(id) ?? entity.physics?.mass ?? Infinity;
    if (elements.things[id]?.ash) {
      if (root !== id) loads.set(root, (loads.get(root) ?? 0) + ashMass(load));
      continue;
    }
    if (resource && resource.quantity > 0)
      load += (units && entity.damage?.mass) || resource.quantity * (kind?.mass ?? Infinity);
    if (elements.things[id]?.amount) load = Infinity;
    loads.set(root, (loads.get(root) ?? 0) + load);
  }
  const result = new Map<string, number>();
  for (const { id, material } of elements.fuels) {
    if (material !== "wood" && material !== "wax") continue;
    const entity = entities.get(id);
    if (
      !entity ||
      !active(entity) ||
      hasCharacter(entity) ||
      entity.physics?.movable === false ||
      tied.has(id) ||
      entity.heldBy ||
      isBorne(state, id) ||
      entity.containment?.containerId ||
      elements.things[id]?.ash
    )
      continue;
    const level = levels.get(entity.spaceId);
    const capacity = entity.damage?.mass ?? masses.get(id) ?? entity.physics?.mass ?? 0;
    if (level && (loads.get(id) ?? 0) <= capacity) result.set(id, level);
  }
  return result;
}

/** A displaced post leaves its bearing point behind even after it comes ashore. */
export function* driftingSupports(
  state: WorldState,
  policy: Pick<WorldBehaviorPolicy, "amounts">,
  afloat?: (id: string) => boolean,
) {
  if (!state.elements?.waters || !state.structure?.length) return;
  if (!afloat) {
    const levels = floatingLevels(state, policy);
    afloat = (id) => !!levels?.has(id);
  }
  const waters = new Set(state.elements.waters.map((body) => body.spaceId));
  for (const { id, standingAt, build } of state.structure) {
    const thing = findEntity(state.entities, id);
    if (
      !thing ||
      thing.damage?.fallen ||
      thing.heldBy ||
      thing.containment?.containerId ||
      isBorne(state, id) ||
      (build && !standingAt)
    )
      continue;
    if (
      afloat(id) ||
      (standingAt &&
        waters.has(standingAt.spaceId) &&
        (standingAt.spaceId !== thing.spaceId ||
          standingAt.pose.frameId !== thing.pose.frameId ||
          !sameCoordinates(standingAt.pose.coordinates, thing.pose.coordinates)))
    )
      yield id;
  }
}
