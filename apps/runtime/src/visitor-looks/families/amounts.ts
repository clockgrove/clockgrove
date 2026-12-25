import { countedAmounts, makeableFrom, withAmounts } from "@clockgrove/kernel";
import { actsOf, type LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    amounts: true;
  }
  interface LookFields {
    /** Exact counts of what the looker holds; every other amount is told in words. */
    readonly counted: ReturnType<typeof countedAmounts>;
    /** What the looker has enough in hand to make. */
    readonly makes: ReturnType<typeof makeableFrom>;
  }
}

export const amountsLookFamily: LookFamily<"amounts"> = {
  id: "amounts",
  acts: ({ installed: { policy } }) =>
    policy.amounts
      ? actsOf("amount-divide", "amount-join", "amount-single", "amount-give", "amount-make")
      : [],
  // What acts divided off or made is seen like any other thing in the room or the visitor's hands.
  map: { order: 15, see: (map, { state }) => withAmounts(map, map.amounts, state) },
  looks: [
    {
      order: 5,
      show({ state, visitor: { personaId }, sight: { policy, possessions } }) {
        const current = { state, possessions };
        const counted = countedAmounts(policy, current, personaId);
        const makes = makeableFrom(policy, current, personaId);
        return { ...(counted.length > 0 && { counted }), ...(makes.length > 0 && { makes }) };
      },
    },
  ],
};
