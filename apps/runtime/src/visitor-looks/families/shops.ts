import {
  knownVisitorItem,
  standingStall,
  visitorDark,
  visitorInView,
  visitorItemById,
} from "@clockgrove/kernel";
import { actsOf, type LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    shops: true;
  }
  interface LookFields {
    readonly stalls: readonly { stockId: string; money: string; unitPrice: number }[];
  }
}
export const shopsLookFamily: LookFamily<"shops"> = {
  id: "shops",
  acts: ({ installed: { policy } }) =>
    policy.stallMoney ? actsOf("stall-post", "stall-buy", "stall-withdraw") : [],
  looks: [
    {
      order: 21,
      show({ state, view: { spaceId }, sight: { policy, possessions, observer } }) {
        if (!state.stalls?.length || visitorDark(policy, spaceId, state, observer.senses))
          return {};
        const visible = visitorInView(policy, { state, possessions }, observer, spaceId);
        const stalls = state.stalls.flatMap((row) => {
          if (
            row.spaceId !== spaceId ||
            row.money !== policy.stallMoney ||
            !visible?.has(row.stockId) ||
            !standingStall(state, policy.ownership, row)
          )
            return [];
          const item = visitorItemById(policy, row.stockId);
          const seen = item && knownVisitorItem(policy, observer, item);
          return seen ? [{ stockId: seen.id, money: row.money, unitPrice: row.unitPrice }] : [];
        });
        return stalls.length ? { stalls } : {};
      },
    },
  ],
};
