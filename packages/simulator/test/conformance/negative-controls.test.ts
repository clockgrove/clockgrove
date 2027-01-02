import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { encodeResource } from "@clockgrove/world-pack-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { OUTPUTS_ROOT, outputsDirectory, packOutputsDirectory } from "../../cli/reference.js";
import { REPO_ROOT } from "../../cli/repo.js";
import { decodeCanonicalBytes } from "../../src/canonical-decode.js";
import { advance, SECTION_EPOCH } from "../scenario/harness.js";
import { checkContractCoverage, checkScenarioGoldenLayout } from "./checks.js";
import { checkExternalPack } from "./external.js";
import { ConformanceFailure } from "./failure.js";
import {
  FIXTURE_SCENARIO,
  type FixturePackOptions,
  fixtureScenario,
  writeFixturePack,
} from "./fixture-pack.js";
import { checkEngineNeutrality } from "./neutrality.js";
import { type LoadedPack, loadPack } from "./pack-source.js";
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
  it("passes a pack whose recording keeps totals", { timeout: TIMEOUT }, async () => {
    const { reports } = await nodeOnly(await packWith("totals-pack", { summarised: true }));
    expect(reports).toHaveLength(1);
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
    "names the first differing event, with and without the expected output on the machine",
    async () => {
      const pack = await packWith("first-event-pack", { golden: "mismatch" });
      const document = join(pack.directory, "scenarios", `${FIXTURE_SCENARIO}.json`);
      const actualDocument = await readFile(document);
      const failure = await failureOf(() => nodeOnly(pack));
      const blind = /first differing event: runs\[main\]\.events\[(\d+)\]: actual #\1 /u;
      const index = Number(blind.exec(failure.message)?.[1]);
      // The reference's own scenario (fixture-pack's "mismatch" document) runs clean and keeps its output.
      const expected = {
        ...fixtureScenario(),
        steps: [advance("span", SECTION_EPOCH + 120000n, "live", 60000n)],
      };
      await writeFile(document, encodeResource(expected));
      await nodeOnly(await loadPack(pack.directory));
      await writeFile(document, actualDocument);
      const exact = await failureOf(async () => nodeOnly(await loadPack(pack.directory)));
      const named = new RegExp(
        `events\\[${index}\\]: expected (no event #${index}|#${index} .*), actual #${index} `,
      );
      expect(exact.message).toMatch(named);
      // Independently: the decoded event lists of both kept outputs first differ at that index.
      const kept = [...exact.message.matchAll(/(?:expected|actual) (\/\S+\.json)/gu)];
      const [left, right] = await Promise.all(
        kept.map(async ([, path]) => {
          const decoded = decodeCanonicalBytes(await readFile(path!));
          return (decoded.ok ? (decoded.value as { runs: { events: unknown[] }[] }) : null)!
            .runs[0]!.events;
        }),
      );
      const text = (value: unknown) =>
        JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? `${item}n` : item));
      const firstDiffering = left!.findIndex((event, at) => text(event) !== text(right![at]));
      expect(firstDiffering === -1 ? left!.length : firstDiffering).toBe(index);
    },
    TIMEOUT,
  );

  it(
    "writes the full output of a miss in a checkout pack under .scenario-outputs/, the directory CI uploads",
    async () => {
      // The uploaded path is `.scenario-outputs/` at the checkout root (the hand-over's upload step).
      expect(relative(REPO_ROOT, OUTPUTS_ROOT)).toBe(".scenario-outputs");
      // A pack inside the checkout, in the git-ignored outputs root so no pack discovery sees it.
      const holder = join(OUTPUTS_ROOT, ".control-packs");
      await mkdir(holder, { recursive: true });
      const root = await mkdtemp(join(holder, "pack-"));
      temporary.push(root);
      const pack = await loadPack(
        await writeFixturePack(root, "uploaded-pack", { golden: "mismatch" }),
      );
      temporary.push(packOutputsDirectory(pack.directory));
      const failure = await failureOf(() => nodeOnly(pack));
      expect(failure.message).toMatch(/first differing event: runs\[main\]\.events\[\d+\]/u);
      const output = /actual (\S+\.json);/u.exec(failure.message)?.[1];
      expect(output?.startsWith(join(OUTPUTS_ROOT, relative(REPO_ROOT, pack.directory)))).toBe(
        true,
      );
      const decoded = decodeCanonicalBytes(await readFile(output!));
      expect(decoded.ok).toBe(true);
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

  it(
    "passes a world pack without engine contract coverage through pack check, and fails it as an engine pack",
    async () => {
      const pack = await packWith("bare-pack", { bare: true });
      const coverage = await failureOf(() => checkContractCoverage(pack));
      expect(coverage.message).toContain('check "contract-coverage"');
      expect(await checkExternalPack(pack.directory)).toHaveLength(2);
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
