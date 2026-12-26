import { expect } from "vitest";
import { act, blanks, digits, type FamilyWords } from "../guest-word-case.js";

const stockId = "beacon.axe-01";
const tillId = "beacon.chair";
const retrieve = "Take the logs back out of the chest.";

export const words: FamilyWords = {
  world: "company",
  order: 20,
  stacks: { chair: ["coin", 4] },
  behavior: { shops: { schemaVersion: 1, money: "coin", listings: [] } },
  script: { [retrieve]: act("take-out", { objectId: stockId, containerId: "beacon.chest" }) },
  says: {
    async before({ call }, token) {
      await call("shared_go", { token, exit: "south" });
      await call("shared_attempt", { token, text: retrieve });
      for (const thingId of [stockId, tillId]) {
        await call("shared_carry", { token, act: "pickup", thingId });
        const claim = await call("shared_commons", { token, kind: "own-claim", objectId: thingId });
        expect(claim.value.outcome).toMatchObject({ status: "committed" });
        await call("shared_carry", { token, act: "drop", thingId });
      }
    },
    words: "Sell these logs for twelve coins each.",
    picks: act(
      "stall-post",
      { stockId, tillId },
      blanks(digits(0, 12, String(Number.MAX_SAFE_INTEGER).length)),
    ),
    became: { kind: "stall-post", stockId, tillId, unitPrice: 12 },
    records: [
      {
        type: "visitor.commons",
        payload: {
          fact: {
            action: "stall-post",
            stall: { stockId, tillId, kind: "log", money: "coin", unitPrice: 12 },
          },
        },
      },
    ],
  },
};
