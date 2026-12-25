import { act, blanks, type Case, type FamilyWords, picksOf } from "../guest-word-case.js";

/** Acts that take words of the player's own, on a plot of Tallowmere's that they own. */
const LOT = "tallowmere.lot-2";
const BUILD = "I build the Snug, a warm nook, by the low door and back by the green door.";
export const building = {
  claim: {
    words: "This plot is mine.",
    picks: act("claim"),
    records: [{ type: "visitor.commons", payload: { fact: { action: "claim" } } }],
  },
  build: {
    words: BUILD,
    picks: act(
      "build",
      {},
      blanks({
        a0_first: "10",
        a0_last: "11",
        a1_first: "16",
        a1_last: "17",
        a2_first: "3",
        a2_last: "4",
        a3_first: "5",
        a3_last: "7",
      }),
    ),
    became: {
      kind: "build",
      exit: "low door",
      returnExit: "green door",
      name: "the Snug",
      description: "a warm nook",
    },
    records: [
      {
        type: "visitor.commons",
        payload: {
          fact: {
            action: "build",
            spaceId: LOT,
            exit: "low door",
            returnExit: "green door",
            name: "the Snug",
            description: "a warm nook",
          },
        },
      },
    ],
  },
  describe: {
    words: "Call the Snug the Den, a cold cave.",
    picks: act(
      "describe",
      { spaceId: LOT },
      blanks({ a0_first: "4", a0_last: "5", a1_first: "6", a1_last: "8" }),
    ),
    became: { kind: "describe", spaceId: LOT, name: "the Den", description: "a cold cave" },
    records: [
      {
        type: "visitor.commons",
        payload: { fact: { action: "describe", name: "the Den", description: "a cold cave" } },
      },
    ],
  },
  name: {
    words: "My lamp is Wick, small and bright.",
    picks: act(
      "name",
      { objectId: "made-1" },
      blanks({ a0_first: "4", a0_last: "4", a1_first: "5", a1_last: "7" }),
    ),
    became: { kind: "name", objectId: "made-1", name: "Wick", description: "small and bright" },
    records: [
      {
        type: "visitor.commons",
        payload: { fact: { action: "name", name: "Wick", description: "small and bright" } },
      },
    ],
  },
} satisfies Readonly<Record<string, Case>>;

/** Who may come into the room they built: a friend beside them, then nobody. */
export const inviting = (friend: unknown) =>
  ({
    invite: {
      words: "My friend may come into the Den.",
      picks: act("access", { spaceId: LOT, entry: "invited" }, blanks({ a0_0: "yes" })),
      became: { kind: "access", spaceId: LOT, entry: "invited", admit: friend },
      records: [
        {
          type: "visitor.commons",
          payload: { fact: { action: "access", spaceId: LOT, admitted: [friend] } },
        },
      ],
    },
    revoke: {
      words: "Nobody is invited into the Den any more.",
      picks: act("access", { spaceId: LOT, entry: "invited", admit: "" }),
      records: [
        {
          type: "visitor.commons",
          payload: { fact: { action: "access", spaceId: LOT, entry: "invited", admitted: [] } },
        },
      ],
    },
  }) satisfies Readonly<Record<string, Case>>;

export const UNSAID = "I build a room here.";
const UNSAID_BLANKS = ["a0_last", ...[1, 2, 3].flatMap((at) => [`a${at}_first`, `a${at}_last`])];

export const words: FamilyWords = {
  world: "town",
  order: 10,
  says: {
    words: "I could knock up a lamp from that clay.",
    picks: act("make", { recipeId: "lamp" }),
    records: [{ type: "visitor.commons", payload: { fact: { action: "make", recipeId: "lamp" } } }],
  },
  script: {
    ...picksOf({ ...building, ...inviting("") }),
    [UNSAID]: act(
      "build",
      {},
      { first: "none", ...Object.fromEntries(UNSAID_BLANKS.map((name) => [name, "none"])) },
    ),
  },
};
