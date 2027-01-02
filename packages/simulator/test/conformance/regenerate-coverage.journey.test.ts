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
const PACKS = ["east", "north"];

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
    const run = (...options: string[]) =>
      promisify(execFile)(
        process.execPath,
        [
          join(REPO_ROOT, "scripts/regenerate-goldens.mjs"),
          `--worlds=${join(root, "worlds")}`,
          `--proofs=${join(root, "proofs")}`,
          ...options,
        ],
        { cwd: REPO_ROOT, maxBuffer: 64 * 1024 * 1024, timeout: RUN_TIMEOUT },
      );
    try {
      // Two packs share a scenario name: <pack>/<name> names just one. `north`'s scenario has no
      // step, so no rule of the pack emits an intent.
      for (const pack of PACKS) await writeFixturePack(join(root, "worlds"), pack);
      await writeFile(
        join(root, "worlds/north/scenarios", `${FIXTURE_SCENARIO}.json`),
        encodeResource({ ...(fixtureScenario() as Json), steps: [] } as Json),
      );
      const before = await snapshot(join(root, "worlds"));
      const one = await run(`--scenario=east/${FIXTURE_SCENARIO}`);
      expect(decisions(one.stdout)).toEqual({
        [`east scenario ${FIXTURE_SCENARIO}`]: `replay: named by --scenario=east/${FIXTURE_SCENARIO}`,
      });
      expect(one.stdout).toContain("1 unit(s) replayed, 3 not named");
      expect(await snapshot(join(root, "worlds"))).toEqual(before);

      // The full run accepts and confirms north's golden mismatch, then fails its rule-intent check:
      // the reference is put back, and the proof of the confirmed reference is not recorded, so the
      // next run replays it.
      const failed = await run().then(
        () => expect.unreachable("the run should fail"),
        (error: { code: number; stdout: string; stderr: string }) => error,
      );
      expect(failed.code).toBe(1);
      expect(failed.stderr).toContain(
        "north (check rule-intent-coverage): no rule of the pack emits an intent",
      );
      expect(failed.stdout).toContain(
        `not recording the proof of north scenario ${FIXTURE_SCENARIO}: its reference changed since it was replayed`,
      );
      expect(await snapshot(join(root, "worlds"))).toEqual(before);
    } finally {
      await rm(root, { recursive: true, force: true });
      for (const pack of PACKS)
        await rm(packOutputsDirectory(join(root, "worlds", pack)), {
          recursive: true,
          force: true,
        });
    }
  },
  RUN_TIMEOUT * 2,
);
