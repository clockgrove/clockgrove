import type { GuestFamily } from "../family.js";
import { kind, list } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    lifting: true;
  }
  interface GuestLook {
    /** What people here lift together, or ask this visitor to. */
    readonly lifts?: readonly {
      readonly objectId: unknown;
      readonly name: unknown;
      readonly state: unknown;
      readonly people: unknown;
      readonly bearers: unknown;
    }[];
  }
}

export const liftingGuestFamily: GuestFamily<"lifting"> = {
  id: "lifting",
  look: {
    fields: {
      lifts: {
        order: 39,
        value: ({ lifts }) =>
          Array.isArray(lifts)
            ? list(lifts).map(({ objectId, name, state, people, bearers }) => ({
                objectId,
                name,
                state,
                people,
                bearers,
              }))
            : undefined,
      },
    },
  },
  commons: {
    order: 80,
    actions: {
      lift: { fields: ["objectId", "personId"] },
      accept: { fields: ["personId", "help", "objectId"] },
      decline: { fields: ["personId", "help", "objectId"] },
      "let-go": { fields: [] },
    },
    schemas: { help: kind("lift") },
    description:
      "; ask a person or character here (`personId`) to `lift` a thing with you, one at a time until as many agree as it takes, answer such an ask (`help`: `lift`), or let go of it; while you carry it with others, going through an exit takes all of you",
  },
};
