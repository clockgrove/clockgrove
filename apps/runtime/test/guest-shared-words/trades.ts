import { act, blanks, digits, type FamilyWords } from "../guest-word-case.js";

/** What a wide-open number, such as what a trade asks for, is told in. */
const ANY = String(Number.MAX_SAFE_INTEGER).length;
/** A claimed bed's can holds ten. */
const WATER_PLACES = 2;
export const OVER = "Bettany, two hundred and three of my water for four of your cress?";

export const words: FamilyWords = {
  world: "farm",
  order: 20,
  says: {
    words: "Bettany, one of my water for four of your cress?",
    picks: act(
      "trade-offer",
      { to: "wick.bettany", give: "water", want: "food" },
      blanks({ ...digits(0, 1, WATER_PLACES), ...digits(1, 4, ANY) }),
    ),
    became: {
      kind: "trade-offer",
      to: "wick.bettany",
      give: "water",
      want: "food",
      giveQuantity: 1,
      wantQuantity: 4,
    },
    records: [
      {
        type: "visitor.commons",
        payload: {
          fact: {
            action: "trade-offer",
            offer: { give: { kind: "water", quantity: 1 }, want: { kind: "food", quantity: 4 } },
          },
        },
      },
    ],
  },
  script: {
    // The amount has more digits than any they could give: its last alone would be a smaller trade.
    [OVER]: act(
      "trade-offer",
      { to: "wick.bettany", give: "water", want: "food" },
      blanks({ ...digits(0, 3, WATER_PLACES), a0_1: "longer", ...digits(1, 4, ANY) }),
    ),
  },
};
