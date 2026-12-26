// test-tier: 0
// test-seconds: 1
// test-claim: The Worker accepts every qualification scenario as it is committed: a changed scenario or
//  pack that leaves its old hash behind is named here.
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { scenarioInputs } from "../local/wave8-scenarios.js";
import { QUALIFICATION_INPUTS } from "../src/qualification-scenarios.js";

it("pins the input of each scenario as it is committed", async () => {
  const committed = (await scenarioInputs()).map(({ name, input }) => ({
    name,
    sha256: createHash("sha256").update(input).digest("hex"),
  }));
  expect(committed.filter(({ sha256 }) => !QUALIFICATION_INPUTS.has(sha256))).toEqual([]);
  expect(QUALIFICATION_INPUTS.size).toBe(committed.length);
});
