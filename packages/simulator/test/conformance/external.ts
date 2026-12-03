import { checkAssetManifests } from "./asset-manifests.js";
import {
  checkArtifactImmutability,
  checkContractCoverage,
  checkReproducibleBuild,
  checkScenarioGoldenLayout,
  checkSeedGenesis,
  checkValidateAndBuild,
} from "./checks.js";
import { loadPack } from "./pack-source.js";
import { ResourceLedger } from "./runtime.js";
import { checkScenarios } from "./scenarios.js";

export async function checkExternalPack(directory: string, assetsRoot: string) {
  const pack = await loadPack(directory);
  await checkAssetManifests(pack.name, assetsRoot);
  const build = await checkValidateAndBuild(pack);
  await checkReproducibleBuild(pack);
  await checkArtifactImmutability(pack);
  await checkSeedGenesis(pack, build);
  await checkContractCoverage(pack);
  checkScenarioGoldenLayout(pack);
  const { reports } = await checkScenarios(pack, new ResourceLedger());
  return reports;
}
