import type { StoredEvent } from "@clockgrove/application";
import type { Narrator, ObjectId, SpaceId } from "@clockgrove/contracts";
import type { VisitorIdentity, WorldState } from "@clockgrove/domain";
import { livingLook, rosterFacts, visitorsOf } from "@clockgrove/kernel";
import { guestCitation } from "./guest-citations.js";
import type { Look, SightedRead } from "./visitor-looks/family.js";
import { peopleHere, recognisedLook, visiblePeople } from "./visitor-looks/people.js";
import { narratorOf } from "./visitors.js";

interface Moment {
  state: WorldState;
  through: bigint;
}

/** Track the cut separately from permission to see it. A guessed event id alone proves nothing. */
export function historicalMoment<Speech>(at: string, identity: VisitorIdentity, limit: number) {
  const matches = (id: string) =>
    id === at || (at.startsWith("perceived:") && guestCitation(id) === at);
  let recent: Speech[] = [];
  let speech: Speech[] = [];
  let current: WorldState | undefined;
  let selected: Moment | undefined;
  let witnessed = false;
  let hearing: bigint | undefined;
  let command: StoredEvent["commandId"] | undefined;
  let start: Moment | undefined;
  return {
    // Private hearings have positions between the rows folded by sceneHistory.
    hearing(id: string, sequence: bigint) {
      if (matches(id)) hearing = sequence;
    },
    replayed(event: StoredEvent, before: WorldState, state: WorldState) {
      const through = event.partitionSequence;
      current = state;
      if (hearing !== undefined && through > hearing) return;
      const changed = before.visitors !== state.visitors;
      const prior = !changed ? undefined : visitorsOf(before).body(identity);
      const next = !changed ? undefined : visitorsOf(state).body(identity);
      if (at !== "last") {
        if (prior?.spaceId !== next?.spaceId) recent = [];
        if (hearing !== undefined) selected = { state, through: hearing };
        if (matches(event.eventId)) selected = { state, through };
        return;
      }
      // Leaving puts down what the player held before recording the transition.
      if (!start || command !== event.commandId) {
        command = event.commandId;
        start = { state: before, through: through - 1n };
      }
      if (
        prior &&
        prior.spaceId &&
        !prior.steppedOut &&
        next &&
        (!next.spaceId || next.steppedOut)
      ) {
        selected = start;
        speech = recent;
        recent = [];
      }
      if (prior?.spaceId !== next?.spaceId) recent = [];
    },
    current: () => current,
    perceived(id: string, words?: Speech) {
      if (words) {
        recent.push(words);
        if (recent.length > limit) recent.shift();
      }
      if (matches(id)) {
        witnessed = true;
        speech = recent.slice();
      }
    },
    complete: () => witnessed && !!selected,
    result: () => (selected && (at === "last" || witnessed) ? { ...selected, speech } : undefined),
  };
}

export interface PastLook {
  place: { id: SpaceId; name: string; description: string };
  things: readonly {
    id: string;
    name: string;
    description: string;
    container?: { id: string; name: string } | undefined;
    lit?: boolean | undefined;
  }[];
  people: ReturnType<typeof visiblePeople>;
  exits: readonly { id: string; name: string | undefined; to: SpaceId | undefined }[];
  inventory: readonly ObjectId[];
  light: "dark" | "illuminated" | "ambient";
  burning?: readonly string[];
  narrator?: Narrator;
}

/** Allow only descriptions. No open acts, current games, leadership, clock or revision. */
export async function describePast(read: Look & SightedRead): Promise<PastLook> {
  const look = await recognisedLook(read, read);
  const { view, ways, made, lighting, carried } = livingLook(look);
  const people = visiblePeople(look, await peopleHere(look));
  return {
    ...narratorOf(read.sight.policy),
    place: { id: view.spaceId, name: view.name, description: view.description },
    things: [
      ...view.entities.map(({ id, name, description, container, lit }) => ({
        id,
        name,
        description,
        container,
        lit,
      })),
      ...made,
    ],
    people,
    exits: ways.map(({ name: id }) => {
      const exit = view.exits.find((way) => way.name === id);
      return { id, name: exit?.destination, to: exit?.to };
    }),
    inventory: carried.map((item) => item.id),
    ...lighting,
    ...rosterFacts(
      look,
      people.map((p) => p.id),
    ),
  };
}
