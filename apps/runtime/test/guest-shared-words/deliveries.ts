import { expect } from "vitest";
import { act, type FamilyWords } from "../guest-word-case.js";

const terms = { promised: { kind: "water", quantity: 1 }, deadline: "9007199254740991" };

export const words: FamilyWords = {
  // An agreement needs someone to make it with: words answer one that stands, and never set its terms.
  world: "company",
  order: 30,
  says: {
    words: "Never mind the water I promised you.",
    picks: act("delivery-withdraw", { deliveryId: "*" }),
    became: { kind: "delivery-withdraw", deliveryId: expect.any(String) },
    async before({ call }, token) {
      const friend = (await call("play_join")).value;
      // By now the guest is off seeing the charts.
      await call("go", { token: friend.token, exit: "north" });
      const other = { kind: "persona", personaId: friend.personaId };
      const offer = { kind: "delivery-offer", role: "debtor", other, ...terms };
      const { outcome } = (await call("play_act", { token, action: offer })).value;
      expect(outcome).toMatchObject({ status: "committed" });
    },
    records: [{ type: "visitor.commons", payload: { fact: { action: "delivery-withdraw" } } }],
  },
};
