import type { WorldEntity } from "@clockgrove/domain";
import {
  canCount,
  countedAmounts,
  makeableFrom,
  visitorDark,
  withAmounts,
} from "@clockgrove/kernel";
import type { LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    amounts: true;
  }
  interface LookFields {
    /** Exact counts of what the looker holds, if their senses can count it; the rest is in words. */
    readonly counted: ReturnType<typeof countedAmounts>;
    /** What the looker has enough in hand to make, by those counts. */
    readonly makes: ReturnType<typeof makeableFrom>;
  }
}

export const amountsLookFamily: LookFamily<"amounts"> = {
  id: "amounts",
  // What acts divided off or made is seen like any other thing in the room or the visitor's hands.
  map: { order: 15, see: (map, { state }) => withAmounts(map, map.amounts, state) },
  looks: [
    {
      order: 5,
      show({ view, state, visitor: { personaId }, sight: { policy, possessions, observer } }) {
        const current = { state, possessions };
        // A look tells no number that looking closely at the thing would not.
        const lit = !visitorDark(policy, view.spaceId, state, observer.senses);
        const counts = (thing: WorldEntity) => canCount(policy, thing, lit);
        const counted = countedAmounts(policy, current, personaId, counts);
        const makes = makeableFrom(policy, current, personaId, counts);
        return { ...(counted.length > 0 && { counted }), ...(makes.length > 0 && { makes }) };
      },
    },
  ],
};
