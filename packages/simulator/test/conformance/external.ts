import {
  checkArtifactImmutability,
  checkReproducibleBuild,
  checkScenarioGoldenLayout,
  checkSeedGenesis,
  checkValidateAndBuild,
  validatePack,
} from "./checks.js";
import { loadPack } from "./pack-source.js";
import { ResourceLedger } from "./runtime.js";
import { checkScenarios } from "./scenarios.js";

/**
 * `pack check`: a world pack's checks on its own content. Contract coverage is the engine's test of
 * itself and runs only on the engine's own packs (`conformance.test.ts`).
 */
export async function checkExternalPack(directory: string) {
  return (await checkExternalPackWithFindings(directory)).reports;
}

export async function checkExternalPackWithFindings(directory: string) {
  const pack = await loadPack(directory);
  const validation = validatePack(pack);
  const build = await checkValidateAndBuild(pack, validation);
  const validated = await validation;
  const finding = validated.ok && validated.value.nameFinding;
  await checkReproducibleBuild(pack);
  await checkArtifactImmutability(pack);
  await checkSeedGenesis(pack, build);
  checkScenarioGoldenLayout(pack);
  const { reports } = await checkScenarios(pack, new ResourceLedger());
  return { reports, ...(finding && { findings: [finding] }) };
}
