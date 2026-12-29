// Where a visitor of a living world now is, as one answer the factory makes a picture and a sound
// clip from (issue 2187). It holds what their own look tells and nothing more.

import {
  burningSpaces,
  heardStandingSounds,
  lookAsVisitor,
  nameReading,
  visitorBodySenses,
  visitorItem,
  visitorItemById,
} from "@clockgrove/kernel";

import { latestDoorWitness } from "@clockgrove/persistence";
import { radioRecord } from "./turn-radio.js";
import { type LivingScene, livingLook } from "./visitor-look.js";
import type { SightedRead } from "./visitor-looks/family.js";
import { peopleHere } from "./visitor-looks/people.js";

// Use the kernel's original ids, before public handles or grouped placements obscure them.
function shelfPrivacy(
  { policy, observer }: SightedRead["sight"],
  { made, shown, inView, lighting }: LivingScene,
  people: readonly string[],
) {
  const persona = observer.personaId;
  const personas = people.filter((id) => id !== persona);
  const things = made.map(({ id }) => id);
  let privateView = false;
  const placed = new Set<string>();
  for (const id of shown.keys()) {
    const seen = inView.get(id)!;
    if (seen.held) continue;
    placed.add(id);
    // A held container can still be named by a visible child.
    const parent = seen.entity.containment?.containerId;
    if (parent && shown.has(parent)) placed.add(parent);
  }
  for (const id of placed) {
    const seen = inView.get(id)!;
    const thing = shown.get(id)!;
    const item = visitorItemById(policy, id)!;
    if (seen.entity.made || item.media?.mediaId !== undefined) things.push(id);
    // A find lying openly in the light no longer requires this visitor's knowledge.
    if (item.discoverBy || item.group) {
      const ordinary = visitorItem(policy, undefined, item, lighting.light !== "dark", seen.entity);
      if (ordinary?.id !== thing.id) privateView = true;
    }
  }
  return {
    persona,
    personas,
    things,
    personal: privateView || personas.length > 0 || things.length > 0,
  };
}

/**
 * The factory reads the answer of a private game (`decodePrivateGameAnswer`), so this is one: a living
 * world has no turn or score of its own to tell, and the factory draws neither.
 */
export async function readVisitorTurn(read: SightedRead): Promise<
  | {
      readonly ok: true;
      readonly answer: { guestId: string; moves: number } & Record<string, unknown>;
      readonly radio: object;
      readonly shelfPrivacy: ReturnType<typeof shelfPrivacy>;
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
    shelfPrivacy: shelfPrivacy(sight, scene, people),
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
