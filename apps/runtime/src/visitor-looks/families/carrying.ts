import { publicVisitorInventory } from "@clockgrove/application";
import type { LookFamily } from "../family.js";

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
