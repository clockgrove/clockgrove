import {
  nameReading,
  screenedByCover,
  visitorBodySenses,
  visitorDark,
  visitorHandle,
  visitorItemById,
} from "@clockgrove/kernel";
import { presentVisitors } from "@clockgrove/persistence";
import { recognisesVisitorsAt } from "../scene-perceptions.js";
import type { Look } from "./family.js";

function withoutSight({ sight, view, state }: Look) {
  return (
    visitorDark(sight.policy, view.spaceId, state, sight.observer.senses) ||
    !visitorBodySenses(sight.policy).includes("sight")
  );
}

/** Only direct holdings of people this look already recognises by sight. */
export function visiblePeople(look: Look, people: readonly string[]) {
  const { sight, view, person, state } = look;
  if (withoutSight(look)) return people.map(person);
  const carried = new Map<string, { id: string; name: string }[]>();
  for (const thing of state.entities) {
    const holder = thing.heldBy;
    if (
      holder?.kind !== "persona" ||
      thing.spaceId !== view.spaceId ||
      thing.containment?.containerId
    )
      continue;
    const item = visitorItemById(sight.policy, thing.objectId);
    if (!item?.discoverBy) continue;
    const items = carried.get(holder.personaId) ?? [];
    items.push({ id: visitorHandle(sight.policy, item), name: item.name, ...nameReading(item) });
    carried.set(holder.personaId, items);
  }
  return people.map((id) => ({
    ...person(id),
    ...(carried.has(id) && { carrying: carried.get(id) }),
  }));
}

// Sensing and care use the same authorised roster within a single look.
const rosters = new WeakMap<Look, ReturnType<typeof presentVisitors>>();

/**
 * A visitor can recognise voices in darkness, but that does not let them count cards in other hands.
 * A sightless body learns speakers through actual hearings, never from silent presence.
 */
export async function peopleHere(
  look: Look,
  sightOnly = false,
): ReturnType<typeof presentVisitors> {
  const { client, authorization, visitor, state, resources, view, sight } = look;
  if (!sight.beside?.length) return [];
  const senses = visitorBodySenses(sight.policy);
  if (!senses.includes("sight")) return [];
  const dark = withoutSight(look);
  if (
    (dark && (sightOnly || !senses.includes("hearing"))) ||
    !recognisesVisitorsAt(
      state,
      resources,
      view.spaceId,
      visitor.personaId,
      dark ? "sound" : "sight",
    )
  )
    return [];
  const previous = rosters.get(look);
  if (previous) return previous;
  const people = presentVisitors(
    client,
    authorization,
    visitor,
    sight.beside.filter((body) => !screenedByCover(state, view.spaceId, body.coverId)),
  );
  rosters.set(look, people);
  return people;
}
