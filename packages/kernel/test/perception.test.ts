import { describe, expect, it } from "vitest";
import { perceptionEvidence } from "./perception.scenario.js";
import { perceptionEvidenceProblems } from "./spatial-evidence.js";

describe("kernel audience resolver evidence", () => {
  it("covers every reason and refusal code, attention included, per the perception contract", async () => {
    expect(perceptionEvidenceProblems(await perceptionEvidence())).toEqual([]);
  });
});
