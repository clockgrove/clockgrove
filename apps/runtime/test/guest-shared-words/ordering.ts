import { expect } from "vitest";
import { act, type FamilyWords } from "../guest-word-case.js";

export const words: FamilyWords = {
  world: "lighthouse",
  order: 145,
  says: {
    words: "Keeper, where are you off to?",
    picks: act("question", { characterId: "beacon.master" }),
    records: [{ type: "order.held", payload: {} }],
    /** The keeper is sent on an errand. */
    async before({ call }, token) {
      // They go nowhere while they are about to lift something, or with the chair in their arms.
      await call("shared_commons", { token, kind: "let-go" });
      const keeper = { token, characterId: "beacon.master" };
      await call("shared_ask", { ...keeper, act: "drop", thingId: "beacon.chair" });
      const sent = await call("shared_order", {
        ...keeper,
        act: "send",
        place: "beacon.gallery",
        task: "find",
        thing: "beacon.chair",
      });
      expect(sent.value.outcome).toMatchObject({ status: "committed" });
    },
  },
  things: { "beacon.master": { manner: { heeds: ["go", "drop"] } } },
};
