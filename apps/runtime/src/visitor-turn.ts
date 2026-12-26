// Where a visitor of a living world now is, as one answer the media desk makes a picture and a sound
// clip from (issue 2187). It holds what their own look tells and nothing more.
import { isCharacter } from "@clockgrove/domain";
import {
  lookAsVisitor,
  visitorDark,
  visitorHandle,
  visitorInView,
  visitorInventory,
  visitorItem,
  visitorItemById,
  visitorItemsOf,
} from "@clockgrove/kernel";
import { placeLight } from "@clockgrove/simulator";
import { isGuestPrincipal } from "./guest-shared.js";
import type { SightedRead } from "./visitor-looks/family.js";
import { peopleHere } from "./visitor-looks/people.js";

/**
 * The desk reads the answer of a private game (`decodePrivateGameAnswer`), so this is one: a living
 * world has no turn or score of its own to tell, and the desk draws neither.
 */
export async function readVisitorTurn(
  read: SightedRead,
): Promise<
  | { readonly ok: true; readonly answer: object }
  | { readonly ok: false; readonly code: string; readonly reason: string }
> {
  const { authorization, visitor, state, sight } = read;
  const { policy, anchor, possessions, observer } = sight;
  const view = lookAsVisitor(policy, anchor, state, possessions, observer);
  if (!view.ok) return view;
  const { spaceId } = view;
  const { personaId, senses } = observer;
  const lit = !visitorDark(policy, spaceId, state, senses);
  const inView = visitorInView(policy, { state, possessions }, observer, spaceId) ?? new Map();
  // By the handle a look shows: whether a light burns, a group's when any of its lights does, and
  // who of those in view is somebody.
  const burning = new Map<string, boolean>();
  const residents = new Set<string>();
  for (const item of visitorItemsOf(policy, inView.keys())) {
    const id = visitorItem(policy, observer, item, lit)?.id;
    if (id === undefined) continue;
    if (item.light)
      burning.set(id, burning.get(id) === true || senses.burning.some((one) => one === item.id));
    if (id === visitorHandle(policy, item) && isCharacter(inView.get(item.id)?.entity))
      residents.add(id);
  }
  const lighted = <Thing extends { readonly id: string }>(thing: Thing) =>
    burning.has(thing.id) ? { ...thing, lit: burning.get(thing.id)! } : thing;
  const people = await peopleHere({
    ...read,
    view,
    // A signed-in visitor's look never names another visitor.
    guest: isGuestPrincipal(authorization.principalId),
    watching: false,
    clockPolicy: undefined,
  });
  return {
    ok: true,
    answer: {
      gameId: visitor.worldId,
      guestId: personaId,
      turn: 0,
      score: 0,
      outcome: "playing",
      look: {
        ...view,
        entities: view.entities.filter(({ id }) => !residents.has(id)).map(lighted),
      },
      light: placeLight(policy, spaceId, { state, senses }),
      inventory: visitorInventory(possessions, personaId).flatMap((id) => {
        const item = visitorItemById(policy, id);
        const held = item && visitorItem(policy, observer, item, lit);
        return held ? [lighted(held)] : [];
      }),
      people: [
        ...people.map(read.person),
        ...view.entities.flatMap(({ id, name }) =>
          residents.has(id) ? [{ id, name, kind: "inhabitant" as const }] : [],
        ),
      ],
    },
  };
}
