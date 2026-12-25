import type { GuestFamily } from "../family.js";
import { list } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    amounts: true;
  }
  interface GuestLook {
    /** How many are in the looker's own hands: every other amount is told in words. */
    readonly counted?: readonly {
      readonly id: unknown;
      readonly count: unknown;
      readonly unit: unknown;
    }[];
    /** What they have enough in hand to make. */
    readonly makes?: readonly { readonly id: unknown; readonly name: unknown }[];
  }
}

export const amountsGuestFamily: GuestFamily<"amounts"> = {
  id: "amounts",
  look: {
    fields: {
      counted: {
        order: 52,
        value: ({ counted }) =>
          Array.isArray(counted)
            ? list(counted).map(({ id, count, unit }) => ({ id, count, unit }))
            : undefined,
      },
      makes: {
        order: 54,
        value: ({ makes }) =>
          Array.isArray(makes) ? list(makes).map(({ id, name }) => ({ id, name })) : undefined,
      },
    },
  },
  commons: {
    actions: {
      "amount-divide": { order: 210, fields: ["objectId", "quantity"] },
      "amount-join": { order: 220, fields: ["objectId", "withObjectId"] },
      "amount-single": { order: 230, fields: ["objectId"] },
      "amount-give": { order: 240, fields: ["objectId", "quantity", "to"] },
      "amount-make": { order: 250, fields: ["recipeId", "times"] },
    },
    schemas: { times: { type: "integer", minimum: 1 } },
    description: {
      order: 40,
      text: "; or handle what comes in amounts, such as logs or sheep, in your hands or lying loose here (`objectId`): divide some off, join one amount with another, single one out as an individual, give some to someone here, or make a thing `makes` lists from what you hold",
    },
  },
  answered: ({ value }) => (typeof value.made === "string" ? { thingId: value.made } : undefined),
};
