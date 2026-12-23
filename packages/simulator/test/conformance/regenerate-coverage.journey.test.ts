import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { packOutputsDirectory } from "../../cli/reference.js";
import type { Json } from "../fixtures/lamp-hall.js";
import { FIXTURE_SCENARIO, fixtureScenario, writeFixturePack } from "./fixture-pack.js";
import { REPO_ROOT } from "./pack-source.js";

const RUN_TIMEOUT = 240_000;
const PACKS = ["east", "west", "north"];

async function snapshot(root: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    files[path.slice(root.length + 1)] = (await readFile(path)).toString("base64");
  }
  return files;
}

/** The replay and skip lines of a run: `{ "<label>": "replay: <reason>" | "skip: <reason>" }`. */
function decisions(stdout: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const match of stdout.matchAll(/^goldens:regenerate: (replay|skip) (.+?): (.+)$/gmu))
    found[match[2]!] = `${match[1]}: ${match[3]}`;
  return found;
}

it(
  "replays the one scenario a pack-qualified --scenario names, and keeps each pack's rule-intent check",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "clockgrove-coverage-")));
    const run = (on: string, ...options: string[]) =>
      promisify(execFile)(
        process.execPath,
        [
          join(REPO_ROOT, "scripts/regenerate-goldens.mjs"),
          `--worlds=${join(root, on)}`,
          `--proofs=${join(root, "proofs")}`,
          ...options,
        ],
        { cwd: REPO_ROOT, maxBuffer: 64 * 1024 * 1024, timeout: RUN_TIMEOUT },
      );
    try {
      // Two packs share a scenario name: the bare name names both, <pack>/<name> just one.
      for (const pack of ["east", "west"]) await writeFixturePack(join(root, "named"), pack);
      const named = await snapshot(join(root, "named"));
      const one = await run("named", `--scenario=east/${FIXTURE_SCENARIO}`);
      expect(decisions(one.stdout)).toEqual({
        [`east scenario ${FIXTURE_SCENARIO}`]: `replay: named by --scenario=east/${FIXTURE_SCENARIO}`,
      });
      expect(one.stdout).toContain("1 unit(s) replayed, 3 not named");
      await expect(run("named", "--scenario=south/hall-day")).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining("no scenario or long run is named south/hall-day"),
      });
      expect(await snapshot(join(root, "named"))).toEqual(named);

      // A pack none of whose scenarios has a rule emit an intent fails the rule-intent check, after
      // its golden mismatch was accepted and confirmed: the reference is put back, and the next run,
      // with no proof of that reference, fails the same way.
      await writeFixturePack(join(root, "coverage"), "north");
      // With no step, no rule runs.
      await writeFile(
        join(root, "coverage/north/scenarios", `${FIXTURE_SCENARIO}.json`),
        encodeResource({ ...(fixtureScenario() as Json), steps: [] } as Json),
      );
      const uncovered = await snapshot(join(root, "coverage"));
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await expect(run("coverage")).rejects.toMatchObject({
          code: 1,
          stderr: expect.stringContaining(
            "north (check rule-intent-coverage): no rule of the pack emits an intent",
          ),
        });
        expect(await snapshot(join(root, "coverage"))).toEqual(uncovered);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
      for (const pack of PACKS)
        for (const tree of ["named", "coverage"])
          await rm(packOutputsDirectory(join(root, tree, pack)), { recursive: true, force: true });
    }
  },
  RUN_TIMEOUT * 4,
);
