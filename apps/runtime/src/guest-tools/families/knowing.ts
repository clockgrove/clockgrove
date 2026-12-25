import type { GuestFamily } from "../family.js";
import { list, message } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    knowing: true;
  }
  interface GuestLook {
    /** What the visitor knows how to do. */
    readonly knowHow?: readonly { readonly id: unknown; readonly name: unknown }[];
    readonly tiredness?: { readonly level: unknown; readonly limit: unknown };
  }
}

export const knowingGuestFamily: GuestFamily<"knowing"> = {
  id: "knowing",
  look: {
    fields: {
      knowHow: {
        order: 36,
        value: ({ knowHow }) =>
          Array.isArray(knowHow) ? list(knowHow).map(({ id, name }) => ({ id, name })) : undefined,
      },
      tiredness: {
        order: 37,
        value(seen) {
          const tiredness = message(seen.tiredness);
          return tiredness && { level: tiredness.level, limit: tiredness.limit };
        },
      },
    },
  },
  commons: {
    actions: {
      teach: { order: 310, fields: ["knowHow", "to"] },
      read: { order: 320, fields: ["objectId"] },
    },
    description: {
      order: 60,
      text: "; teach someone here (`to`) a `knowHow` your look lists, or read a thing for what it teaches",
    },
  },
  // However it was learnt: worked out by a use, read, or taught by a character who was asked.
  answered({ value }) {
    return Array.isArray(value.learned) ? { learned: value.learned } : undefined;
  },
};
