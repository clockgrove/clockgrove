import { expect } from "vitest";
import { act, type FamilyWords } from "../guest-word-case.js";

const objectId = "beacon.axe-01";

export const words: FamilyWords = {
  world: "paced",
  order: 20,
  says: {
    async before({ call }, caller) {
      const { token } = (await call("shared_join")).value;
      // Both pickups share one interval, so the caller's next act starts at its end.
      for (const [player, thingId] of [
        [token, objectId],
        [caller, "beacon.hammer"],
      ]) {
        const pickup = await call("shared_carry", { token: player, act: "pickup", thingId });
        expect(pickup.value.outcome.status).toBe("committed");
      }
    },
    words: "Call the red axe back to where it started.",
    picks: act("recall", { objectId }),
    records: [
      { type: "visitor.commons", payload: { fact: { kind: "recalled", objectId } } },
      { type: "ClockPolicyChanged", payload: {} },
    ],
    passesTime: 10_000,
  },
};
