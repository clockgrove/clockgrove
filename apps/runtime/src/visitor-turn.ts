// Where a visitor of a living world now is, as one answer the media desk makes a picture and a sound
// clip from (issue 2187). It holds what their own look tells and nothing more.

import { lookAsVisitor } from "@clockgrove/kernel";
import { isGuestPrincipal } from "./guest-shared.js";
import { livingLook } from "./visitor-look.js";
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
  const base = lookAsVisitor(sight.policy, sight.anchor, state, sight.possessions, sight.observer);
  if (!base.ok) return base;
  const scene = livingLook({ state, sight, view: base });
  const { view, lighting, residents, carried, ways, made } = scene;
  const { personaId } = sight.observer;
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
        exits: ways,
        entities: [...view.entities.filter(({ id }) => !residents.has(id)), ...made],
      },
      light: lighting.light,
      inventory: carried,
      people: [
        ...people.map(read.person),
        ...view.entities.flatMap(({ id, name }) =>
          residents.has(id) ? [{ id, name, kind: "inhabitant" as const }] : [],
        ),
      ],
    },
  };
}
