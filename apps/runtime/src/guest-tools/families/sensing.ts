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
      things: {
        order: 30,
        value: (seen) =>
          list(seen.entities).map(({ id, name, description }) => ({ id, name, description })),
      },
      people: {
        order: 60,
        value: (seen) => list(seen.people).map(({ id, name, kind }) => ({ id, name, kind })),
      },
    },
    actions: [{ order: 70, actions: (seen) => [{ kind: "wait" }, ...placeActions(seen.spaceId)] }],
  },
};
