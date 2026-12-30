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
    order: 40,
    actions: {
      "amount-divide": { fields: ["objectId", "quantity"] },
      "amount-join": { fields: ["objectId", "withObjectId"] },
      "amount-single": { fields: ["objectId"] },
      "amount-give": { fields: ["objectId", "quantity", "to"] },
      "amount-make": { fields: ["recipeId", "times"], optional: ["confirm"] },
    },
    schemas: {
      quantity: { type: "integer", minimum: 1 },
      times: { type: "integer", minimum: 1 },
    },
    description:
      "; or handle what comes in amounts, such as logs or sheep, in your hands or lying loose here (`objectId`): divide some off, join one amount with another, single one out as an individual, give some to someone here, or make a thing `makes` lists from what you hold",
  },
  answered: ({ value }) => (typeof value.made === "string" ? { thingId: value.made } : undefined),
};
