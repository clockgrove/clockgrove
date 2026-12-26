import { actsOf, type LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    trades: true;
  }
}

export const tradesLookFamily: LookFamily<"trades"> = {
  id: "trades",
  // What is in hand is traded as a plot's goods are, so nobody needs a plot.
  acts: ({ state }) =>
    state.trades ? actsOf("trade-offer", "trade-accept", "trade-decline", "trade-withdraw") : [],
};
