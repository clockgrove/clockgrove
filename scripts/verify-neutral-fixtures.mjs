import "../packages/simulator/cli/typescript-hooks.mjs";
import assert from "node:assert/strict";
import { join } from "node:path";

const { loadPack, REPO_ROOT } = await import(
  "../packages/simulator/test/conformance/pack-source.ts"
);
const { checkScenarioGoldenLayout } = await import(
  "../packages/simulator/test/conformance/checks.ts"
);
const { checkScenarios } = await import("../packages/simulator/test/conformance/scenarios.ts");
const { ResourceLedger } = await import("../packages/simulator/test/conformance/runtime.ts");

for (const [name, count] of [
  ["fixture", 4],
  ["fixture/reference", 23],
]) {
  const pack = await loadPack(join(REPO_ROOT, "packages/simulator/test/fixtures/neutral", name));
  checkScenarioGoldenLayout(pack);
  assert.equal(pack.scenarios.length, count);
  for (const scenario of pack.scenarios) {
    console.info(`Checking ${name}/${scenario.name}`);
    await checkScenarios({ ...pack, scenarios: [scenario] }, new ResourceLedger(), {
      workers: false,
      ruleIntents: false,
    });
  }
}
