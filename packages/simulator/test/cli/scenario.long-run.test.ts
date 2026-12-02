import { describe, expect, it } from "vitest";
import { committedScenarios, expectCommittedScenariosMatch } from "./committed-scenarios.js";

// Long-run suite (pnpm test:long-run): the `simulate scenario` CLI path on a pack that
// scenario.test.ts leaves out, on its one small scenario. Every committed scenario is replayed once
// in Node per PR (conformance.test.ts) and once in workerd here (conformance.long-run.test.ts).
const SCENARIO = { pack: "playground", name: "weathered-rock" };

describe("simulate scenario through the executable", () => {
  it("runs a committed scenario of another pack in Node, matching its golden, without touching worlds/", async () => {
    expect(await committedScenarios()).toContainEqual(SCENARIO);
    await expectCommittedScenariosMatch([SCENARIO]);
  });
});
