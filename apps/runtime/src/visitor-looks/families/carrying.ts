import { publicVisitorInventory } from "@clockgrove/application";
import { actsOf, type LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    carrying: true;
  }
  interface LookFields {
    readonly inventory: readonly string[];
  }
}

export const carryingLookFamily: LookFamily<"carrying"> = {
  id: "carrying",
  // Whom to ask, and to do what, is told by the same rules as doing it oneself.
  acts: ({ installed: { policy } }) =>
    policy.mobility
      ? [
          ...actsOf("carry", "use", "ask"),
          ...(policy.mobility.archetypes.some((item) => item.container) ? actsOf("put") : []),
        ]
      : [],
  looks: [
    {
      order: 70,
      show: ({ view, state, sight: { policy, possessions, observer } }) => ({
        ...((policy.mobility || policy.games?.some((game) => game.starts)) && {
          inventory: publicVisitorInventory(policy, { state, possessions }, view.spaceId, observer),
        }),
      }),
    },
  ],
};
