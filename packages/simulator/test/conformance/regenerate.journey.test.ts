import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { packOutputsDirectory, parseReference } from "../../cli/reference.js";
import { REPO_ROOT } from "./pack-source.js";

// Each regeneration runs the fixture pack's conformance (workerd included) once or twice.
const RUN_TIMEOUT = 240_000;

async function snapshot(root: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(root, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    files[path.slice(root.length + 1)] = (await readFile(path)).toString("base64");
  }
  return files;
}

/** The fixture pack's committed 30-day long run, cut to one day so that it runs in seconds. */
async function shortLongRun(): Promise<Record<string, any>> {
  const file = join(REPO_ROOT, "worlds", "fixture", "long-runs", "long-run-30-days.json");
  const document = JSON.parse(await readFile(file, "utf8"));
  const to = { $bigint: String(100_000 + 86_400_000) };
  document.steps[0].to = to;
  document.variants[0].steps[0].to = to;
  return document;
}

it(
  "regenerates a wrong or missing reference in place and leaves worlds unchanged otherwise",
  async () => {
    const worlds = await realpath(await mkdtemp(join(tmpdir(), "clockgrove-regenerate-")));
    try {
      for (const entry of ["manifest.json", "resources", "scenarios", "goldens"])
        await cp(join(REPO_ROOT, "worlds", "fixture", entry), join(worlds, "fixture", entry), {
          recursive: true,
        });
      const run = () =>
        promisify(execFile)(
          process.execPath,
          [
            join(REPO_ROOT, "scripts/regenerate-goldens.mjs"),
            `--worlds=${worlds}`,
            `--proofs=${worlds}-proofs`,
          ],
          {
            cwd: REPO_ROOT,
            // The stage's environment never redirects the command: only --worlds does.
            env: {
              ...process.env,
              CLOCKGROVE_CONFORMANCE_WORLDS: join(worlds, "elsewhere"),
            },
            maxBuffer: 64 * 1024 * 1024,
            timeout: RUN_TIMEOUT,
          },
        );
      const longRunDocument = await shortLongRun();
      const longRun = join(worlds, "fixture", "long-runs", "long-run-30-days.json");
      await mkdir(dirname(longRun));
      await writeFile(longRun, JSON.stringify(longRunDocument));
      // Even with no proofs and a confirmation due, opening the check-only year would fail.
      await writeFile(join(dirname(longRun), "long-run-one-year.json"), "invalid JSON");
      const before = await snapshot(worlds);

      // The long run has no reference yet: the command creates it, a file of hashes.
      const longRunReference = join(dirname(longRun), "goldens", "long-run-30-days.json");
      await run();
      const committed = await snapshot(worlds);
      const created = "fixture/long-runs/goldens/long-run-30-days.json";
      expect(committed).toEqual({ ...before, [created]: expect.any(String) });
      const reference = parseReference(await readFile(longRunReference));
      expect(reference?.runs.map((entry) => entry.eventBlocks?.summarised)).toEqual([true, true]);

      // Restore missing and stale scenario references and the stale long-run reference together.
      await writeFile(
        longRunReference,
        (await readFile(longRunReference, "utf8")).replace(
          /"events": "[0-9a-f]{64}"/,
          `"events": "${"0".repeat(64)}"`,
        ),
      );
      const golden = join(worlds, "fixture", "goldens", "neutral-conformance.json");
      const bytes = await readFile(golden);
      bytes[100] = bytes[100]! ^ 1;
      await writeFile(golden, bytes);
      await rm(join(worlds, "fixture", "goldens", "rule-chain.json"));
      await run();
      expect(await snapshot(worlds)).toEqual(committed);

      // A long run that fails its own checks is no reference: the stale scenario reference the
      // conformance phase accepted is put back, and the long-run reference is left as it was.
      await writeFile(golden, bytes);
      longRunDocument.assertions[0].value = false;
      await writeFile(longRun, JSON.stringify(longRunDocument));
      const failing = await snapshot(worlds);
      await expect(run()).rejects.toMatchObject({
        code: 70,
        stderr: expect.stringContaining("failed its long-run checks: scenario-assertions"),
      });
      expect(await snapshot(worlds)).toEqual(failing);
      longRunDocument.assertions[0].value = true;
      await writeFile(longRun, JSON.stringify(longRunDocument));

      await writeFile(golden, bytes);
      const scenario = join(worlds, "fixture", "scenarios", "neutral-conformance.json");
      await writeFile(
        scenario,
        (await readFile(scenario, "utf8")).replace('"value":"seek-water"', '"value":"seek-food"'),
      );
      const broken = await snapshot(worlds);
      await expect(run()).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringMatching(
          /other than a golden mismatch:\n {2}- .*\(check scenario-assertions, golden-match\)\nNo file under /,
        ),
      });
      expect(await snapshot(worlds)).toEqual(broken);
    } finally {
      await rm(worlds, { recursive: true, force: true });
      await rm(`${worlds}-proofs`, { recursive: true, force: true });
      await rm(packOutputsDirectory(join(worlds, "fixture")), { recursive: true, force: true });
    }
  },
  RUN_TIMEOUT * 6,
);
