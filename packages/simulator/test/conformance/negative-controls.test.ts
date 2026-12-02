import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { outputsDirectory, packOutputsDirectory } from "../../cli/reference.js";
import { checkScenarioGoldenLayout } from "./checks.js";
import { ConformanceFailure } from "./failure.js";
import { FIXTURE_SCENARIO, type FixturePackOptions, writeFixturePack } from "./fixture-pack.js";
import { checkEngineNeutrality } from "./neutrality.js";
import { type LoadedPack, loadPack, REPO_ROOT, WORLDS_ROOT } from "./pack-source.js";
import { checkPresentationBindings } from "./presentation.js";
import { ResourceLedger } from "./runtime.js";
import { checkScenarios } from "./scenarios.js";

/**
 * Negative controls: the determinism layer must fail when its evidence is wrong. A planted defect in a
 * temporary pack must fail with a message naming the pack and the check.
 */
const TIMEOUT = 240000;
const temporary: string[] = [];

afterEach(async () => {
  for (const directory of temporary.splice(0))
    await rm(directory, { recursive: true, force: true });
});

async function packWith(name: string, options: FixturePackOptions = {}): Promise<LoadedPack> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "clockgrove-conformance-control-")));
  temporary.push(root);
  const pack = await loadPack(await writeFixturePack(root, name, options));
  // The pack's review copies live in the OS temp directory, outside `root`.
  temporary.push(packOutputsDirectory(pack.directory));
  return pack;
}

async function failureOf(run: () => Promise<unknown> | unknown): Promise<ConformanceFailure> {
  try {
    await run();
  } catch (error) {
    if (error instanceof ConformanceFailure) return error;
    throw error;
  }
  throw new Error("expected the conformance check to fail");
}

const nodeOnly = (pack: LoadedPack) =>
  checkScenarios(pack, new ResourceLedger(), { workers: false });

describe("conformance negative controls", () => {
  it("fails presentation bindings to another pack, a missing actor and the wrong entity", async () => {
    const pack = await loadPack(join(WORLDS_ROOT, "fixture"));
    const directory = await mkdtemp(join(tmpdir(), "clockgrove-presentation-control-"));
    temporary.push(directory);
    const assetsRoot = join(directory, "assets");
    await mkdir(join(assetsRoot, "fixture-critter"), { recursive: true });
    const asset = JSON.parse(
      await readFile(
        join(REPO_ROOT, "packages/contracts/test/fixtures/asset-manifest/approved.json"),
        "utf8",
      ),
    );
    asset.semantic.entity = "beacon.master";
    await writeFile(join(assetsRoot, "fixture-critter", "idle.json"), JSON.stringify(asset));
    const binding = {
      assetId: "fixture-critter",
      animationFamily: "idle",
      accessibilityLabel: "Keeper",
    };
    await writeFile(
      join(directory, "presentation.json"),
      JSON.stringify({
        presentationVersion: 1,
        assetManifestVersion: 2,
        pack: { id: "clockgrove.test-world", version: "9.0.0" },
        bindings: [
          { ...binding, objectId: "beacon.ghost" },
          { ...binding, objectId: "beacon.larder" },
        ],
        effects: [
          { role: "path", assetId: "fixture-critter", animationFamily: "idle", objectId: null },
          { role: "rain", assetId: "fixture-critter", animationFamily: "idle", objectId: null },
          { role: "puddle", assetId: "fixture-critter", animationFamily: "idle", objectId: null },
          {
            role: "lantern",
            assetId: "fixture-critter",
            animationFamily: "idle",
            objectId: "beacon.master",
          },
          {
            role: "window",
            assetId: "fixture-critter",
            animationFamily: "idle",
            objectId: "beacon.master",
          },
          {
            role: "selection",
            assetId: "fixture-critter",
            animationFamily: "idle",
            objectId: null,
          },
        ],
      }),
    );
    const failure = await failureOf(() =>
      checkPresentationBindings({ ...pack, directory }, assetsRoot),
    );
    expect(failure.problems.map(({ check, detail }) => `${check}: ${detail}`)).toEqual([
      "presentation-bindings: presentation names clockgrove.test-world@9.0.0, the pack is clockgrove.test-world@1.2.0",
      "presentation-bindings: bindings[0]: beacon.ghost is not an actor of the pack",
      "presentation-bindings: bindings[1]: manifest fixture-critter/idle depicts beacon.master, not beacon.larder",
    ]);
  });

  it("refuses surface treatments the pack does not declare and a decal budget too small for its marks", async () => {
    const pack = await loadPack(join(WORLDS_ROOT, "fixture", "reference"));
    const directory = await mkdtemp(join(tmpdir(), "clockgrove-surface-control-"));
    temporary.push(directory);
    const presentation = JSON.parse(
      await readFile(join(pack.directory, "presentation.json"), "utf8"),
    );
    // The bark (4 marks), porch (4) and bed (3) draw marks at medium: 11 decals, one over 10.
    presentation.surfaces.decals.medium = 10;
    presentation.surfaces.zones.push({ zoneId: "attic-floor", label: "The attic floor" });
    presentation.surfaces.treatments.push({
      ...presentation.surfaces.treatments[0],
      band: "charred",
    });
    await writeFile(join(directory, "presentation.json"), JSON.stringify(presentation));
    const failure = await failureOf(() => checkPresentationBindings({ ...pack, directory }));
    expect(failure.problems.map(({ check, detail }) => `${check}: ${detail}`)).toEqual([
      "presentation-bindings: surfaces.zones[4]: attic-floor is not a zone of the pack",
      "presentation-bindings: surfaces.treatments[7]: wear/charred is not a band of the pack",
      "presentation-bindings: surfaces.decals.medium: SURFACE_DECAL_BUDGET_EXCEEDED: 11 marks, budget 10",
    ]);
  });

  it(
    "fails a mismatched reference, naming the run and part, and keeps both outputs for review",
    async () => {
      const pack = await packWith("mismatch-pack", { golden: "mismatch" });
      const failure = await failureOf(() => nodeOnly(pack));
      expect(failure.message).toContain('pack "mismatch-pack"');
      expect(failure.message).toContain('check "golden-match"');
      expect(failure.message).toContain(`scenario ${FIXTURE_SCENARIO}: reference mismatch`);
      expect(failure.message).toMatch(/differing parts: .*runs\[main\]\.events/u);
      const actual = join(pack.directory, "goldens", `${FIXTURE_SCENARIO}.actual.json`);
      expect(failure.message).toContain(actual);
      const outputs = outputsDirectory(pack.directory, FIXTURE_SCENARIO);
      expect(failure.message).toContain(`full outputs in ${outputs}`);
      const output = /actual (\S+\.json);/u.exec(failure.message)?.[1];
      expect(output?.startsWith(outputs)).toBe(true);
      expect(existsSync(output!)).toBe(true);
      const committed = await readFile(join(pack.directory, "goldens", `${FIXTURE_SCENARIO}.json`));
      expect(Array.from(committed)).toEqual(Array.from(pack.goldens[0]!.bytes));
    },
    TIMEOUT,
  );

  it(
    "fails a missing reference without writing one into the pack",
    async () => {
      const pack = await packWith("missing-pack", { golden: "missing" });
      const failure = await failureOf(() => nodeOnly(pack));
      expect(failure.message).toContain('check "golden-match"');
      expect(existsSync(join(pack.directory, "goldens", `${FIXTURE_SCENARIO}.json`))).toBe(false);
      const layout = await failureOf(() => checkScenarioGoldenLayout(pack));
      expect(layout.message).toContain('check "scenario-golden-layout"');
    },
    TIMEOUT,
  );

  it("fails an engine source that uses a pack identity or a reference-world name outside comments", async () => {
    const pack = await packWith("neutral-pack");
    const engine = await mkdtemp(join(tmpdir(), "clockgrove-conformance-engine-"));
    temporary.push(engine);
    await writeFile(
      join(engine, "clean.ts"),
      '// sec.parent and green-lake only in a comment\nexport const note = "neutral";\n',
    );
    await checkEngineNeutrality([pack], [engine]);
    await writeFile(join(engine, "planted.ts"), 'export const keeper = "sec.parent";\n');
    const identity = await failureOf(() => checkEngineNeutrality([pack], [engine]));
    expect(identity.message).toContain('check "engine-neutrality"');
    expect(identity.message).toContain("planted.ts:1");
    await rm(join(engine, "planted.ts"));
    await writeFile(join(engine, "named.ts"), "export const who = `green-lake`;\n");
    const named = await failureOf(() => checkEngineNeutrality([], [engine]));
    expect(named.message).toContain("green-lake");
  });
});
