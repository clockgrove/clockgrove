import type { SpaceId } from "@clockgrove/contracts";
import { findEntity, type WorldEntity, type WorldState } from "@clockgrove/domain";
import type { ThingLookup } from "../live-world/world-rows.js";
import { withFastenings } from "./fastenings.js";
import { emptyVisitorSenses, type VisitorSenses } from "./knowledge.js";
import type { VisitorMap } from "./map.js";
import { indexedSpaces } from "./rooms.js";
import { openings } from "./spans.js";
import { op, visit } from "./steps.js";

export function exposed(entity: WorldEntity) {
  return (
    !entity.containment?.containerId && (!entity.lifecycle || entity.lifecycle.status === "active")
  );
}

/** The spaces lit by what burns. Given a lookup, reads only the things that burn. */
// package-export
export function burningSpaces(
  state: WorldState | ThingLookup,
  senses: VisitorSenses,
  policy?: VisitorMap,
  sourceId?: string,
) {
  if (typeof state === "function") {
    const sources = new Set<string>(senses.burning);
    for (const { id } of state.elements?.fuels ?? [])
      if (state.elements?.things[id]?.heat === "burning") sources.add(id);
    return [...sources].flatMap((id) => {
      if (sourceId && id !== sourceId) return [];
      const entity = state(id);
      // Physical settlement shares the pre-act flame ids across both versions.
      // A process can spend the last fuel without moving the light.
      return entity &&
        !state.elements?.things[id]?.ash &&
        (entity.burning || state.elements?.things[id]?.heat === "burning") &&
        exposed(entity)
        ? [entity.spaceId]
        : [];
    });
  }
  const burning = new Set<string>();
  for (const id of senses.burning) {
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
  const candidates = sourceId ? [findEntity(state.entities, sourceId)] : state.entities;
  for (const entity of candidates) {
    if (!entity) continue;
    visit();
    if (
      !state.elements?.things[entity.objectId]?.ash &&
      (op(burning.has(entity.objectId)) ||
        state.elements?.things[entity.objectId]?.heat === "burning") &&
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
        for (const id of flaming) {
          visit();
          op(lit.add(id));
        }
        for (const space of policy.spaces) {
          visit();
          if (!op(flaming.has(space.id))) continue;
          for (const id of space.lights ?? []) {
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
  return policy.spaces.flatMap(({ id, lights }) =>
    id === spaceId || lights?.includes(spaceId) ? [id] : [],
  );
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
