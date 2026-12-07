import { expect, it } from "vitest";
import { WORLDS_ROOT } from "../../cli/repo.js";
import { runNamedScenario } from "../../cli/scenario.js";

it("matches the committed reference for a porch claim learned through Tell", async () => {
  const result = await runNamedScenario({
    packRoot: WORLDS_ROOT,
    name: "porch-testimony",
    runtime: "node",
  });
  expect(result.status, JSON.stringify(result.refusal)).toBe("ok");
  expect(result.result).toMatchObject({
    golden: { status: "match" },
    bundle: {
      assertions: expect.arrayContaining([
        expect.objectContaining({ id: "confidence", observed: 75, passed: true }),
      ]),
    },
  });
});
