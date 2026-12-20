import {
  checkArtifactImmutability,
  checkReproducibleBuild,
  checkScenarioGoldenLayout,
  checkSeedGenesis,
  checkValidateAndBuild,
} from "./checks.js";
import { loadPack } from "./pack-source.js";
import { ResourceLedger } from "./runtime.js";
import { checkScenarios } from "./scenarios.js";

/**
 * `pack check`: a world pack's checks on its own content. Contract coverage is the engine's test of
 * itself and runs only on the engine's own packs (`conformance.test.ts`).
 */
export async function checkExternalPack(directory: string) {
  const pack = await loadPack(directory);
  const build = await checkValidateAndBuild(pack);
  await checkReproducibleBuild(pack);
  await checkArtifactImmutability(pack);
  await checkSeedGenesis(pack, build);
  checkScenarioGoldenLayout(pack);
  const { reports } = await checkScenarios(pack, new ResourceLedger());
  return reports;
}
