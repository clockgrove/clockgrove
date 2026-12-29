// Where a visitor of a living world now is, as one answer the factory makes a picture and a sound
// clip from (issue 2187). It holds what their own look tells and nothing more.

import {
  burningSpaces,
  heardStandingSounds,
  lookAsVisitor,
  nameReading,
  visitorBodySenses,
} from "@clockgrove/kernel";

import { latestDoorWitness } from "@clockgrove/persistence";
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
      readonly partitionId: string;
      readonly doorSequence: string;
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
  const doorSequence =
    hearing && policy.fastenings?.length
      ? await latestDoorWitness(read.client, read.authorization, visitor, read.head)
      : "0";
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
    partitionId: visitor.partitionId,
    doorSequence,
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
