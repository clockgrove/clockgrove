// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 0.2
// test-claim: The audience resolver covers every reason and refusal code the perception contract
//   names
import { describe, expect, it } from "vitest";
import { perceptionEvidence } from "./perception.scenario.js";
import { perceptionEvidenceProblems } from "./spatial-evidence.js";

describe("kernel audience resolver evidence", () => {
  it("covers every reason and refusal code, attention included, per the perception contract", async () => {
    expect(perceptionEvidenceProblems(await perceptionEvidence())).toEqual([]);
  });
});
