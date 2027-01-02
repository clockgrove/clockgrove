// test-tier: 0
// test-seconds: 0.1
// test-claim: Living packs choose a crossing rule independently for each hidden hand and reject unknown rules.
import { expect, it } from "vitest";
import { parseVisitorPolicy } from "../src/index.js";

it("reads a crossing rule per living hand and rejects an invalid rule at that hand", () => {
  const hall = { id: "hall", name: "Hall", description: "A stone hall.", exits: [] };
  const holding = (id: string) => ({
    id,
    stream: "cards",
    pieces: [{ id, name: id }],
    deal: 1,
    outside: "nothing",
  });
  const policy = {
    type: "clockgrove.visitor-policy",
    schemaVersion: 1,
    entrySpaceId: hall.id,
    spaces: [hall],
    entities: [],
    holdings: [
      holding("ordinary"),
      { ...holding("bid"), crossing: "keep" },
      { ...holding("ticket"), crossing: "return" },
      { ...holding("role"), crossing: "carry" },
    ],
  };
  expect(parseVisitorPolicy(policy)).toStrictEqual(policy);
  for (const crossing of ["leave", "", null, true]) {
    const holdings = [...policy.holdings, { ...holding("secret"), crossing }];
    expect(() => parseVisitorPolicy({ ...policy, holdings })).toThrowError(
      expect.objectContaining({
        code: "INVALID_POLICY",
        path: "visitorPolicy.holdings[4].crossing",
      }),
    );
  }
});
