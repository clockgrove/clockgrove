import { expect } from "vitest";
import { act, type FamilyWords } from "../guest-word-case.js";

const objectId = "beacon.axe-01";

export const words: FamilyWords = {
  world: "paced",
  order: 20,
  says: {
    async before({ call }) {
      const { token } = (await call("shared_join")).value;
      const pickup = await call("shared_carry", { token, act: "pickup", thingId: objectId });
      expect(pickup.value.outcome.status).toBe("committed");
    },
    words: "Call the red axe back to where it started.",
    picks: act("recall", { objectId }),
    records: [{ type: "visitor.commons", payload: { fact: { kind: "recalled", objectId } } }],
    passesTime: 10_000,
  },
};
