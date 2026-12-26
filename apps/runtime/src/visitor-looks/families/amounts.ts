import {
  countedAmounts,
  countedHandle,
  makeableFrom,
  visitorDark,
  withAmounts,
} from "@clockgrove/kernel";
import { actsOf, type LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    amounts: true;
  }
  interface LookFields {
    /** Exact counts of what the looker holds, if looking closely would count it; the rest is in words. */
    readonly counted: ReturnType<typeof countedAmounts>;
    /** What the looker has enough in hand to make, by those counts. */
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
  map: {
    order: 15,
    see: (map, { state, anchor, senses }) =>
      withAmounts(
        map,
        map.amounts,
        state,
        anchor === null || !visitorDark(map, anchor, state, senses),
      ),
  },
  looks: [
    {
      order: 5,
      show({ view, state, visitor: { personaId }, sight: { policy, possessions, observer } }) {
        const current = { state, possessions };
        // A look tells no number that looking closely at the thing would not.
        const here = { ...observer, spaceId: view.spaceId };
        const counts = (thing: Parameters<typeof countedHandle>[3]) =>
          countedHandle(policy, state, here, thing);
        const counted = countedAmounts(policy, current, personaId, counts);
        const makes = makeableFrom(policy, current, personaId, counts);
        return { ...(counted.length > 0 && { counted }), ...(makes.length > 0 && { makes }) };
      },
    },
  ],
};
