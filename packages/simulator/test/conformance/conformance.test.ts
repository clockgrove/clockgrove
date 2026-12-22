import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { ACTUAL_SUFFIX } from "../../cli/pack-source.js";
import { parseReference } from "../../cli/reference.js";
import {
  checkArtifactImmutability,
  checkContractCoverage,
  checkReproducibleBuild,
  checkScenarioGoldenLayout,
  checkSeedGenesis,
  checkValidateAndBuild,
} from "./checks.js";
import { checkEngineNeutrality } from "./neutrality.js";
import {
  CONFORMANCE_WORLDS_ROOT,
  discoverPackDirectories,
  loadAllPacks,
  loadPack,
  REPO_ROOT,
  SMALL_PACKS,
} from "./pack-source.js";
import { ResourceLedger } from "./runtime.js";
import { checkScenarios } from "./scenarios.js";

/**
 * The shared pack conformance suite. Every directory under `worlds/` that holds a `manifest.json`
 * is a committed pack and gets the same checks; with no committed pack only the engine-neutrality
 * check has anything to look at.
 */
const directories = discoverPackDirectories();
const RUNTIME_TIMEOUT = 240000;
/**
 * Per PR the small packs run every scenario; the other packs run this fixed set, which covers every
 * scenario step kind (command, advance live and fast-forward, retry, ask; restart is in the fixture pack's
 * rule-chain). Nightly, conformance.long-run.test.ts replays every scenario in Node and a fixed set
 * in workerd, and `pnpm run goldens:regenerate` sets CLOCKGROVE_CONFORMANCE_EVERY_SCENARIO to run
 * them all here.
 */
const PR_SCENARIOS: Readonly<Record<string, readonly string[]>> = {
  reference: ["food-decay-and-conservation", "memory-answers", "porch-testimony"],
  playground: ["weathered-rock"],
  "mirror-room": ["mirror-room-surviving-testimony", "mirror-room-traces"],
  tallowmere: ["tallowmere-hub"],
  wickerfold: ["wickerfold-day"],
};
const everyScenario = process.env.CLOCKGROVE_CONFORMANCE_EVERY_SCENARIO === "1";

describe("pack conformance", () => {
  it("discovers every committed pack under worlds/ (none is a pass)", async () => {
    expect(directories).toEqual([...directories].sort());
    expect((await loadAllPacks()).map((pack) => pack.name)).toEqual(
      directories.map((directory) => basename(directory)),
    );
  });

  it("keeps engine sources free of pack identities and reference-world names", async () => {
    await checkEngineNeutrality(await loadAllPacks());
  });

  it("commits only reference files, under 1 MiB together", () => {
    const files = readdirSync(CONFORMANCE_WORLDS_ROOT, { recursive: true, encoding: "utf8" })
      .filter(
        (path) =>
          basename(dirname(path)) === "goldens" &&
          path.endsWith(".json") &&
          !path.endsWith(ACTUAL_SUFFIX),
      )
      .map((path) => ({ path, bytes: readFileSync(join(CONFORMANCE_WORLDS_ROOT, path)) }));
    for (const { path, bytes } of files)
      expect(parseReference(bytes), `${path} is not a reference file`).not.toBeNull();
    const total = files.reduce((sum, file) => sum + file.bytes.length, 0);
    const largest = files.reduce(
      (top, file) => (file.bytes.length > top.bytes.length ? file : top),
      { path: "none", bytes: new Uint8Array() },
    );
    expect(
      total,
      `references total ${total} bytes; largest ${largest.path} (${largest.bytes.length} bytes)`,
    ).toBeLessThan(1_048_576);
  });

  it("preserves the personality-free neutral-conformance golden", async () => {
    const pack = await loadPack(
      join(REPO_ROOT, "packages/simulator/test/fixtures/neutral/fixture"),
    );
    const scenarios = pack.scenarios.filter(({ name }) => name === "neutral-conformance");
    expect(scenarios).toHaveLength(1);
    await checkScenarios({ ...pack, scenarios }, new ResourceLedger(), {
      workers: false,
      ruleIntents: false,
    });
  });

  for (const directory of directories) {
    describe(`pack ${basename(directory)}`, () => {
      it("validates and builds with the simulator ports", async () => {
        await checkValidateAndBuild(await loadPack(directory));
      });

      it("builds reproducibly from the same and a reordered source", async () => {
        await checkReproducibleBuild(await loadPack(directory));
      });

      it("returns an immutable artifact and leaves the source unchanged", async () => {
        await checkArtifactImmutability(await loadPack(directory));
      });

      it("seeds genesis with the recorded seed projection and verifies the bundle", async () => {
        const pack = await loadPack(directory);
        await checkSeedGenesis(pack, await checkValidateAndBuild(pack));
      });

      it("covers the engine contracts", async () => {
        await checkContractCoverage(await loadPack(directory));
      });

      it("pairs every scenario with exactly one golden", async () => {
        checkScenarioGoldenLayout(await loadPack(directory));
      });

      const name = basename(directory);
      const workers = SMALL_PACKS.includes(name);
      const selected = workers || everyScenario ? undefined : (PR_SCENARIOS[name] ?? []);
      it(
        workers
          ? "runs every scenario identically in Node and workerd and matches its golden"
          : "runs its per-PR scenarios in Node and matches their goldens",
        async () => {
          const pack = await loadPack(directory);
          const scenarios =
            selected === undefined
              ? pack.scenarios
              : pack.scenarios.filter((scenario) => selected.includes(scenario.name));
          if (selected !== undefined)
            expect(scenarios.map((scenario) => scenario.name)).toEqual(selected);
          await checkScenarios({ ...pack, scenarios }, new ResourceLedger(), { workers });
        },
        // Regeneration runs all 21 reference scenarios in this case. Replays alone can take 247s.
        everyScenario && name === "reference" ? 300_000 : RUNTIME_TIMEOUT,
      );
    });
  }
});
