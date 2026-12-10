import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { checkEngineNeutrality } from "./neutrality.js";
import { loadAllPacks, loadPack, REPO_ROOT, WORLDS_ROOT } from "./pack-source.js";
import { ResourceLedger } from "./runtime.js";
import { checkScenarios } from "./scenarios.js";

it("proves the frozen Wave 8 scenarios in Node and workerd against their goldens", async () => {
  const declaration = JSON.parse(
    readFileSync(join(REPO_ROOT, "scripts/ci/wave8-entry.json"), "utf8"),
  ) as { scenarios: { id: string; scenario?: string }[] };
  const referenceNames = declaration.scenarios.filter((item) => item.scenario).map((item) => item.id);
  expect(referenceNames).toHaveLength(9);
  let scenarioCount = 0;
  let assertionCount = 0;
  for (const [directory, names] of [
    ["fixture/reference", referenceNames],
    ["fixture", ["neutral-conformance"]],
    ["mirror-room", undefined],
    ["playground", undefined],
  ] as readonly (readonly [string, readonly string[] | undefined])[]) {
    const pack = await loadPack(join(WORLDS_ROOT, directory));
    const scenarios = names ? pack.scenarios.filter((item) => names.includes(item.name)) : pack.scenarios;
    if (names) expect(scenarios.map((item) => item.name).sort()).toEqual([...names].sort());
    // Each runtime independently executes the committed input and matches its golden.
    const result = await checkScenarios({ ...pack, scenarios }, new ResourceLedger(), {
      workers: true,
      ruleIntents: false,
    });
    expect(result.evidence).toHaveLength(scenarios.length);
    if (names) {
      scenarioCount += scenarios.length;
      assertionCount += scenarios.reduce(
        (total, scenario) => total + (scenario.document as { assertions: unknown[] }).assertions.length,
        0,
      );
    }
  }
  await checkEngineNeutrality(await loadAllPacks());
  expect({ scenarioCount, assertionCount }).toEqual({ scenarioCount: 10, assertionCount: 195 });
  console.info("wave8-entry-conformance: 10 scenarios, 195 assertions in each of Node and workerd; mirror-room, playground and engine-neutrality also pass");
});
