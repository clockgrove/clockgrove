import type { GuestFamily } from "../family.js";
import { placeActions } from "../place-actions.js";
import { list } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    sensing: true;
  }
  interface GuestLook {
    readonly place: {
      readonly id: unknown;
      readonly name: unknown;
      readonly description: unknown;
    };
    readonly heard?: readonly unknown[];
    readonly things: readonly {
      readonly id: unknown;
      readonly name: unknown;
      readonly description: unknown;
    }[];
    readonly people: readonly {
      readonly id: unknown;
      readonly name: unknown;
      readonly kind: unknown;
    }[];
    /** The place's speed in percent, and what anyone there is told, while its time isn't the world's. */
    readonly pace?: unknown;
    /** They were invited only to watch. */
    readonly watching?: true;
  }
}

export const sensingGuestFamily: GuestFamily<"sensing"> = {
  id: "sensing",
  look: {
    fields: {
      place: {
        order: 10,
        value: ({ spaceId, name, description }) => ({ id: spaceId, name, description }),
      },
      heard: {
        order: 15,
        value: ({ heard }) => (Array.isArray(heard) && heard.length ? heard : undefined),
      },
      pace: { order: 20, value: (seen) => seen.pace },
      things: {
        order: 30,
        value: (seen) =>
          list(seen.entities).map(({ id, name, description }) => ({ id, name, description })),
      },
      people: {
        order: 60,
        value: (seen) => list(seen.people).map(({ id, name, kind }) => ({ id, name, kind })),
      },
      watching: { order: 65, value: (seen) => (seen.watching === true ? true : undefined) },
    },
    actions: [
      {
        order: 70,
        watching: true,
        actions: (seen) => [{ kind: "wait" }, ...placeActions(seen.spaceId)],
      },
    ],
  },
};
