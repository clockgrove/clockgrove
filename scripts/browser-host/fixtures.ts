import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { readPackDirectory } from "../../packages/simulator/cli/pack-source.js";
import { parseReference } from "../../packages/simulator/cli/reference.js";
import { root } from "./build.mjs";

export async function frozenFixtures() {
  const freeze = JSON.parse(await readFile(join(root, "tests/ci/wave8-entry.json"), "utf8"));
  const fixtures = [];
  for (const entry of freeze.scenarios) {
    const directories = entry.scenario ? [dirname(dirname(entry.scenario))] : entry.packs;
    for (const directory of directories) {
      const pack = await readPackDirectory(join(root, directory));
      const scenarios = pack.scenarios.filter(
        (file) => !entry.scenario || file.name === basename(entry.scenario, ".json"),
      );
      assert(scenarios.length, `${entry.id}: no frozen scenarios`);
      for (const scenario of scenarios) {
        const golden = pack.goldens.find((file) => file.name === scenario.name);
        assert(golden, `${directory}/${scenario.name}: missing golden`);
        const reference = parseReference(golden.bytes);
        assert(reference, `${directory}/${scenario.name}: invalid golden`);
        fixtures.push({
          id: `${directory}/${scenario.name}`,
          manifest: Array.from(pack.manifest),
          resources: Object.fromEntries(
            Object.entries(pack.resources).map(([key, bytes]) => [key, Array.from(bytes)]),
          ),
          scenario: Array.from(scenario.bytes),
          reference,
        });
      }
    }
  }
  return fixtures;
}
