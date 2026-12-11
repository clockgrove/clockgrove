import { join } from "node:path";
import { it } from "vitest";
import { loadPack, WORLDS_ROOT } from "../conformance/pack-source.js";
import { ResourceLedger } from "../conformance/runtime.js";
import { checkScenarios } from "../conformance/scenarios.js";

it("matches the literal personality place choices and golden in Node and workerd", async () => {
  const pack = await loadPack(join(WORLDS_ROOT, "fixture", "personality"));
  await checkScenarios(
    {
      ...pack,
      scenarios: pack.scenarios.filter((scenario) => scenario.name === "personality-places"),
    },
    new ResourceLedger(),
    { workers: true, ruleIntents: false },
  );
});
