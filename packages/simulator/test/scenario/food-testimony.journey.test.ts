// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 1.2
// test-claim: Two simultaneous diners retain trust and only the told listener seeks the den stash.
import { expect, it } from "vitest";
import { WORLDS_ROOT } from "../../cli/repo.js";
import { runNamedScenario } from "../../cli/scenario.js";

it("uses the companion's food testimony after they arrive together for a meal", async () => {
  const result = await runNamedScenario({
    packRoot: WORLDS_ROOT,
    name: "food-testimony",
    runtime: "node",
  });
  expect(result.result).toMatchObject({
    bundle: {
      assertions: expect.arrayContaining([
        expect.objectContaining({ id: "confidence", observed: 3825, passed: true }),
        expect.objectContaining({ id: "main-choice", passed: true }),
        expect.objectContaining({ id: "untold-choice", passed: true }),
      ]),
    },
  });
  expect(result.status, JSON.stringify(result.refusal)).toBe("ok");
});
