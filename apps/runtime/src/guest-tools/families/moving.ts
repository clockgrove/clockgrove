import type { GuestCommand, GuestFamily } from "../family.js";
import { gameGoals } from "../game-goals.js";
import { type Fields, list } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    moving: true;
  }
  interface GuestLook {
    readonly moves?: number;
    readonly exits: readonly {
      readonly id: unknown;
      readonly name?: unknown;
      readonly article?: unknown;
      readonly proper?: unknown;
      readonly to?: unknown;
    }[];
  }
}

/** Only the exits a move would be accepted through now: a visible way may still be closed. */
const enterable = (seen: Fields) => [
  ...new Set<unknown>(Array.isArray(seen.enterable) ? seen.enterable : []),
];

/** Named as the reply names it: the place it shows, else an exit's destination. */
const arrive: GuestCommand["seen"] = (_sent, { placeId }, { place, exits }) => {
  const destination =
    placeId === place.id ? place : exits.find(({ to }) => to !== undefined && to === placeId);
  const name =
    destination?.name &&
    (destination.article ? `${destination.article} ${destination.name}` : destination.name);
  return name ? `You arrive in ${name}.` : "You arrive.";
};

export const movingGuestFamily: GuestFamily<"moving"> = {
  id: "moving",
  look: {
    fields: {
      moves: {
        order: 19,
        value: (seen) => (typeof seen.moves === "number" ? seen.moves : undefined),
      },
      exits: {
        order: 20,
        value(seen) {
          const exits = list(seen.exits);
          const visible = new Set(exits.map(({ name }) => name));
          return [
            ...exits.map(
              ({
                name,
                destination,
                to,
                destinationArticle: article,
                destinationProper: proper,
              }) => ({ id: name, name: destination, to, proper, article }),
            ),
            ...enterable(seen)
              .filter((id) => !visible.has(id))
              .map((id) => ({ id })),
          ];
        },
      },
    },
    actions: [
      { order: 10, actions: (seen) => enterable(seen).map((exit) => ({ kind: "go", exit })) },
    ],
  },
  // The answer's `token` plays in the place they go to (`withPassage`).
  answered: ({ value: { crossing } }) =>
    crossing === undefined
      ? undefined
      : {
          crossing,
          text: "You are on your way to another place of this world. Play with this token from now on, and look to see when you are there. Once you have left the world, the token you came with joins it again.",
        },
  commands: {
    "visitor.join": { entering: true, report: gameGoals, seen: arrive },
    "visitor.move": {
      partitionRevision: true,
      seen: arrive,
      performed: ({ payload }) =>
        typeof payload?.exit === "string" ? { kind: "move", target: payload.exit } : undefined,
    },
  },
};
