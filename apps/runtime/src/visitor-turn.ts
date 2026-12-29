// Where a visitor of a living world now is, as one answer the factory makes a picture and a sound
// clip from (issue 2187). It holds what their own look tells and nothing more.

import {
  burningSpaces,
  heardStandingSounds,
  livingDoor,
  lookAsVisitor,
  nameReading,
  thingFasteningHold,
  visitorBodySenses,
  visitorHandle,
  visitorItemById,
} from "@clockgrove/kernel";

import { radioRecord } from "./turn-radio.js";
import { livingLook } from "./visitor-look.js";
import type { SightedRead } from "./visitor-looks/family.js";
import { peopleHere } from "./visitor-looks/people.js";

/**
 * The factory reads the answer of a private game (`decodePrivateGameAnswer`), so this is one: a living
 * world has no turn or score of its own to tell, and the factory draws neither.
 */
export async function readVisitorTurn(read: SightedRead): Promise<
  | {
      readonly ok: true;
      readonly answer: { guestId: string; moves: number } & Record<string, unknown>;
      readonly radio: object;
      readonly openings: Record<string, boolean>;
      readonly hearing: boolean;
    }
  | { readonly ok: false; readonly code: string; readonly reason: string }
> {
  const { visitor, state, sight } = read;
  const base = lookAsVisitor(sight.policy, sight.anchor, state, sight.possessions, sight.observer);
  if (!base.ok) return base;
  const scene = livingLook({ state, sight, view: base });
  const { view, lighting, residents, carried, ways, made } = scene;
  const { personaId } = sight.observer;
  const people = await peopleHere({
    ...read,
    view,
    watching: false,
    clockPolicy: undefined,
  });
  const { policy, observer } = sight;
  const hearing = visitorBodySenses(policy).includes("hearing");
  const openings: Record<string, boolean> = {};
  if (hearing && lighting.light !== "dark") {
    for (const { name } of ways) {
      const hold = livingDoor(policy, state, view.spaceId, name);
      if (hold?.condition)
        openings[JSON.stringify([view.spaceId, "exit", name])] = hold.condition !== "fastened";
    }
    for (const [id, thing] of scene.shown) {
      const item = visitorItemById(policy, id);
      if (!item || thing.id !== visitorHandle(policy, item)) continue;
      const hold = thingFasteningHold(policy.fastenings ?? [], state.fastenings ?? {}, id, state);
      if (hold)
        openings[JSON.stringify([view.spaceId, "thing", thing.id])] = hold.condition !== "fastened";
    }
  }
  const visitors = people.map(read.person);
  const radio = radioRecord({
    place: {
      id: view.spaceId,
      name: view.name,
      ...nameReading(view),
      description: view.description,
    },
    people: visitors,
    carried,
    residents,
    things: view.entities,
    made,
    inventory: carried.map(({ id }) => id),
    ...(hearing
      ? {
          heard: heardStandingSounds(
            policy,
            view.spaceId,
            new Set(burningSpaces(state, observer.senses, policy)),
            state,
          ),
        }
      : { withoutHearing: true }),
  });
  return {
    ok: true,
    openings,
    hearing,
    radio,
    answer: {
      gameId: visitor.worldId,
      guestId: personaId,
      turn: 0,
      moves: sight.moves,
      score: 0,
      outcome: "playing",
      look: {
        ...view,
        exits: ways,
        entities: [...view.entities.filter(({ id }) => !residents.has(id)), ...made],
      },
      light: lighting.light,
      ...(lighting.lightLeft && { lightLeft: lighting.lightLeft }),
      inventory: carried,
      people: [
        ...visitors,
        ...view.entities.flatMap(({ id, name, ...item }) =>
          residents.has(id)
            ? [{ id, name, ...nameReading(item), kind: "inhabitant" as const }]
            : [],
        ),
      ],
    },
  };
}
