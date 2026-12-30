import type { SpaceId } from "@clockgrove/contracts";
import {
  entityIsActive,
  exposed,
  findEntity,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";
import type { ThingLookup } from "../live-world/world-rows.js";
import { sightInLight } from "./body-senses.js";
import { lidStates } from "./fastenings.js";
import type { VisitorSenses } from "./knowledge.js";
import type { VisitorMap, VisitorSpace } from "./map.js";
import { containerOpen } from "./possessions.js";
import { indexedSpaces, visitorSpace } from "./rooms.js";
import { openings } from "./spans.js";
import { op, visit } from "./steps.js";

export { exposed };

function burns(state: Pick<WorldState, "elements">, entity: WorldEntity, lit: boolean) {
  const material = state.elements?.things[entity.objectId];
  return !material?.ash && (lit || material?.heat === "burning");
}

/** A pursuer needs the particular light, even in daylight. */
export function heldLightReaches(
  policy: VisitorMap,
  state: WorldState,
  entity: WorldEntity,
  target: string,
) {
  return (
    burns(state, entity, !!entity.burning) &&
    exposed(entity) &&
    lightTargets(indexedSpaces(openings(policy, state)).get(entity.spaceId)).includes(target)
  );
}

/** Only the source room and its direct openings receive light. */
export function lightTargets(room: VisitorSpace | undefined): readonly string[] {
  return room ? [room.id, ...(room.lights ?? [])] : [];
}

/** The spaces lit by active lights or fires. A lookup reads just the sources and their enclosing boxes. */
// package-export
export function burningSpaces(
  state: WorldState | ThingLookup,
  senses: VisitorSenses,
  policy?: VisitorMap,
  sourceId?: string,
) {
  return sourceRooms(state, senses.burning, policy, sourceId);
}

export type Lids = Pick<VisitorMap, "fastenings" | "mobility">;

/** For each thing, the outermost one around it, and whether all between stand open. */
export function enclosures(state: WorldState | ThingLookup, policy: Lids | undefined) {
  let lids: ReadonlyMap<string, boolean> | undefined;
  return (entity: WorldEntity) => {
    let root = entity;
    let open = true;
    while (entityIsActive(root)) {
      const id = root.containment?.containerId;
      if (!id) return { root, open };
      const box = typeof state === "function" ? state(id) : findEntity(state.entities, id);
      if (!box) return;
      lids ??= policy ? lidStates(policy, state) : new Map();
      open &&= lids.get(id) ?? containerOpen(policy?.mobility, box);
      root = box;
    }
    return undefined;
  };
}

function sourceRooms(
  state: WorldState | ThingLookup,
  ids: readonly string[],
  policy?: Lids,
  sourceId?: string,
) {
  const burning = new Set<string>();
  for (const id of ids) {
    visit();
    op(burning.add(id));
  }
  const around = enclosures(state, policy);
  const spaces: SpaceId[] = [];
  function add(entity: WorldEntity, lit: boolean) {
    if (!burns(state, entity, lit)) return;
    const place = around(entity);
    if (place?.open) spaces.push(place.root.spaceId);
  }
  if (typeof state === "function") {
    for (const { id } of state.elements?.fuels ?? [])
      if (state.elements?.things[id]?.heat === "burning") burning.add(id);
    for (const id of burning) {
      if (sourceId && id !== sourceId) continue;
      const entity = state(id);
      // Physical settlement can spend the last fuel while sharing pre-act flame ids.
      if (entity) add(entity, !!entity.burning);
    }
  } else {
    const candidates = sourceId ? [findEntity(state.entities, sourceId)] : state.entities;
    for (const entity of candidates) {
      if (!entity) continue;
      visit();
      add(entity, op(burning.has(entity.objectId)));
    }
  }
  return spaces;
}

/** Orders carry the result of litFrom, but the flames can move before the task is tried. */
export function darkFrom(
  state: WorldState,
  ids: readonly string[],
  policy: Lids | undefined,
  sources: readonly string[] | undefined,
) {
  return (
    sources !== undefined && !sourceRooms(state, ids, policy).some((room) => sources.includes(room))
  );
}

/** Ambient darkness before exposed lights reach the room. Without a snapshot,
 * include every potential source when planning a partial read. */
export function ambientDark(room: VisitorSpace | undefined, state?: WorldState | ThingLookup) {
  if (!room?.darkWhen) return !!room?.dark;
  if (!state) return true;
  return room.darkWhen.some((when) => {
    if ("phase" in when) return state.environment?.phase === when.phase;
    const thing =
      typeof state === "function" ? state(when.thing) : findEntity(state.entities, when.thing);
    const present = thing && entityIsActive(thing) && !state.elements?.things[when.thing]?.ash;
    const matches =
      when.state === "gone"
        ? !present
        : !!present &&
          (when.state === "burning"
            ? thing.burning === true
            : thing.useCondition?.[when.state] === true);
    return matches === (when.value ?? true);
  });
}

/** Rooms whose darkness each call judges against current sources. */
export function lighting(policy: VisitorMap, state: WorldState, senses: VisitorSenses) {
  policy = openings(policy, state);
  let flames: Set<string> | undefined;
  let lit: Set<string> | undefined;
  const burning = () => {
    if (flames) return flames;
    flames = new Set();
    for (const id of burningSpaces(state, senses, policy)) {
      visit();
      op(flames.add(id));
    }
    return flames;
  };
  return {
    burning,
    dark(spaceId: string) {
      if (!ambientDark(op(indexedSpaces(policy).get(spaceId)), state)) return false;
      if (!lit) {
        const flaming = burning();
        lit = new Set();
        for (const space of policy.spaces) {
          visit();
          if (!op(flaming.has(space.id))) continue;
          for (const id of lightTargets(space)) {
            visit();
            op(lit.add(id));
          }
        }
      }
      return !op(lit.has(spaceId));
    },
  };
}

/** The rooms where a source lights `spaceId`, its own among them; undefined where it is never dark. */
// package-export
export function litFrom(
  policy: VisitorMap,
  spaceId: string,
  state?: Pick<WorldState, "fastenings">,
): readonly string[] | undefined {
  policy = openings(policy, state);
  if (!ambientDark(visitorSpace(policy, spaceId))) return undefined;
  return policy.spaces.flatMap((room) => (lightTargets(room).includes(spaceId) ? [room.id] : []));
}

// package-export
export function visitorDark(
  policy: VisitorMap,
  spaceId: string,
  state: WorldState | undefined,
  senses: VisitorSenses,
) {
  if (!state) return ambientDark(op(indexedSpaces(policy).get(spaceId)));
  return lighting(policy, state, senses).dark(spaceId);
}

/** What sight tells this visitor here, before any one act selects a sense. */
// package-export
export function visitorRoomSight(
  policy: VisitorMap,
  spaceId: string,
  state: WorldState,
  senses: VisitorSenses,
) {
  const dark = visitorDark(policy, spaceId, state, senses);
  const { sightless, visible } = sightInLight(policy, !dark);
  return { dark, sightless, visible, unseenName: sightless ? "Somewhere" : "Darkness" };
}
