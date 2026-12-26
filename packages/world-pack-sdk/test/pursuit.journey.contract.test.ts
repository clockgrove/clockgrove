// test-tier: 0
// test-seconds: 0.1
// test-claim: A pack can install the documented pursuit facts and cannot schedule a nonpositive stride.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parseVisitorPolicy } from "../src/index.js";

it("reads the pursuit example and rejects an invalid stride or cover", () => {
  const doc = readFileSync(new URL("../../kernel/docs/pursuit.md", import.meta.url), "utf8");
  const entities = JSON.parse(doc.split("```json")[1]!.split("```")[0]!);
  const policy = {
    type: "clockgrove.visitor-policy",
    schemaVersion: 1,
    entrySpaceId: "hall",
    spaces: [{ id: "hall", name: "hall", description: "A hall.", exits: [] }],
    entities,
  };
  expect(parseVisitorPolicy(policy).entities).toEqual(entities);
  for (const extra of [{ pursuitMs: 0 }, { pursuitMs: -1 }, { pursuitMs: 1.5 }, { cover: "near" }])
    expect(() =>
      parseVisitorPolicy({ ...policy, entities: [{ ...entities[0], ...extra }] }),
    ).toThrow(
      expect.objectContaining({
        code: "INVALID_POLICY",
        path: `visitorPolicy.entities[0].${Object.keys(extra)[0]}`,
      }),
    );
});
