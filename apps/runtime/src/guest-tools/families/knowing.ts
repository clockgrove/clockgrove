import type { GuestFamily } from "../family.js";
import { list, message } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    knowing: true;
  }
  interface GuestLook {
    /** What the visitor knows how to do. */
    readonly knowHow?: readonly {
      readonly id: unknown;
      readonly name: unknown;
      readonly writing?: unknown;
      readonly source?: unknown;
      readonly by?: unknown;
    }[];
    readonly tiredness?: { readonly level: unknown; readonly limit: unknown };
  }
}

export const knowingGuestFamily: GuestFamily<"knowing"> = {
  id: "knowing",
  look: {
    fields: {
      knowHow: {
        order: 37,
        value: ({ knowHow }) =>
          Array.isArray(knowHow)
            ? list(knowHow).map(({ id, name, source, writing, by }) => ({
                id,
                name,
                ...(writing !== undefined && { writing }),
                ...(by !== undefined && { by }),
                ...(source !== undefined && { source }),
              }))
            : undefined,
      },
      tiredness: {
        order: 38,
        value(seen) {
          const tiredness = message(seen.tiredness);
          return tiredness && { level: tiredness.level, limit: tiredness.limit };
        },
      },
    },
  },
  commons: {
    order: 70,
    actions: {
      teach: { fields: ["knowHow", "to"] },
      read: { fields: ["objectId"] },
    },
    description:
      "; teach someone here (`to`) a `knowHow` your look lists, or read a thing for what it teaches",
  },
  // However it was learnt: worked out by a use, read, or taught by a character who was asked.
  answered({ value }) {
    return Array.isArray(value.learned) ? { learned: value.learned } : undefined;
  },
};
