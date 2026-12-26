// test-tier: 0
// test-seconds: 0.1
// test-claim: An unknown world state section blocks play state merging and supplies its name.
import { expect, it } from "vitest";
import { canMergePlayState } from "../src/index.js";

it("keeps an unfamiliar state section distinct and names it", () => {
  const reasons = new Set<string>();
  const state = { revision: 1n, futureSection: { nextAt: 100n } };
  expect(canMergePlayState({ revision: 1n }, reasons)).toBe(true);
  expect(canMergePlayState(state, reasons)).toBe(false);
  expect([...reasons]).toEqual(["futureSection"]);
});
