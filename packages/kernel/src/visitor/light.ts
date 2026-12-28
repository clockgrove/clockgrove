import type { SpaceId } from "@clockgrove/contracts";
import { findEntity, type WorldEntity, type WorldState } from "@clockgrove/domain";
import type { ThingLookup } from "../live-world/world-rows.js";
import { withFastenings } from "./fastenings.js";
import { emptyVisitorSenses, type VisitorSenses } from "./knowledge.js";
import type { VisitorMap, VisitorSpace } from "./map.js";
import { indexedSpaces } from "./rooms.js";
import { openings } from "./spans.js";
import { op, visit } from "./steps.js";

export function exposed(entity: WorldEntity) {
  return (
    !entity.containment?.containerId && (!entity.lifecycle || entity.lifecycle.status === "active")
  );
}

function burns(state: Pick<WorldState, "elements">, entity: WorldEntity, lit: boolean) {
  const material = state.elements?.things[entity.objectId];
  return !material?.ash && (lit || material?.heat === "burning");
}

/** A pursuer needs the particular flame, even in daylight. */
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

/** The spaces lit by what burns. Given a lookup, reads only the things that burn. */
// package-export
export function burningSpaces(
  state: WorldState | ThingLookup,
  senses: VisitorSenses,
  policy?: VisitorMap,
) {
  if (typeof state === "function") {
    const sources = new Set<string>(senses.burning);
    for (const { id } of state.elements?.fuels ?? [])
      if (state.elements?.things[id]?.heat === "burning") sources.add(id);
    return [...sources].flatMap((id) => {
      const entity = state(id);
      // Physical settlement shares the pre-act flame ids across both versions.
      // A process can spend the last fuel without moving the light.
      return entity && burns(state, entity, !!entity.burning) && exposed(entity)
        ? [entity.spaceId]
        : [];
    });
  }
  return flameRooms(state, senses.burning, policy);
}

export function flameRooms(
  state: WorldState,
  ids: readonly string[],
  policy?: Pick<VisitorMap, "fastenings" | "mobility">,
) {
  const burning = new Set<string>();
  for (const id of ids) {
    visit();
    op(burning.add(id));
  }
  // An explicit lid can uncover the flame without anyone removing it from the box.
  const lids = policy?.fastenings && withFastenings(policy, state).mobility?.lids;
  const open =
    lids &&
    new Set(
      lids.flatMap((lid) => {
        const box = lid.open && findEntity(state.entities, lid.objectId);
        return box && exposed(box) ? [box.objectId] : [];
      }),
    );
  const spaces: SpaceId[] = [];
  for (const entity of state.entities) {
    visit();
    if (
      burns(state, entity, op(burning.has(entity.objectId))) &&
      (exposed(entity) ||
        (entity.containment?.containerId &&
          open?.has(entity.containment.containerId) &&
          (!entity.lifecycle || entity.lifecycle.status === "active")))
    )
      spaces.push(entity.spaceId);
  }
  return spaces;
}

/** Rooms whose darkness each call judges against the flames burning at that moment. */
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
      if (!op(indexedSpaces(policy).get(spaceId))?.dark) return false;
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

/** The rooms where a flame lights `spaceId`, its own among them; undefined where it is never dark. */
// package-export
export function litFrom(
  policy: VisitorMap,
  spaceId: string,
  state?: Pick<WorldState, "fastenings">,
): readonly string[] | undefined {
  policy = openings(policy, state);
  if (!indexedSpaces(policy).get(spaceId)?.dark) return undefined;
  return policy.spaces.flatMap((room) => (lightTargets(room).includes(spaceId) ? [room.id] : []));
}

// package-export
export function visitorDark(
  policy: VisitorMap,
  spaceId: string,
  state: WorldState | undefined,
  senses: VisitorSenses = emptyVisitorSenses,
) {
  if (!state) return !!op(indexedSpaces(policy).get(spaceId))?.dark;
  return lighting(policy, state, senses).dark(spaceId);
}
