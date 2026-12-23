import { execFile } from "node:child_process";
import { cp, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { packOutputsDirectory } from "../../cli/reference.js";
import type { Json } from "../fixtures/lamp-hall.js";
import { advance, SECTION_EPOCH } from "../scenario/harness.js";
import { FIXTURE_SCENARIO, fixtureScenario, writeFixturePack } from "./fixture-pack.js";
import { REPO_ROOT } from "./pack-source.js";

const RUN_TIMEOUT = 240_000;
const PACKS = ["east", "west"];
// Shared engine code every simulation loads: a kernel source the replay worker bundles, edited in the
// test's own copy of the command and the sources it loads, never in the checkout.
const ENGINE_SOURCE = "packages/kernel/src/index.ts";
// Vite's caches are no source; everything else of these is copied, the workspace links as they are.
const CACHES = new Set([".vite", ".vite-temp", ".scenario-outputs"]);

/**
 * A copy of the command and the sources it loads under `into`: scripts/ and packages/ with their
 * relative workspace links, so `@clockgrove/kernel` resolves to the copy, and the checkout's
 * third-party node_modules linked in.
 */
async function copySources(into: string): Promise<void> {
  for (const directory of ["scripts", "packages"])
    await cp(join(REPO_ROOT, directory), join(into, directory), {
      recursive: true,
      verbatimSymlinks: true,
      filter: (source) => !CACHES.has(basename(source)),
    });
  for (const file of ["package.json", "tsconfig.base.json"])
    await cp(join(REPO_ROOT, file), join(into, file));
  await symlink(join(REPO_ROOT, "node_modules"), join(into, "node_modules"));
}

async function snapshot(root: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    files[path.slice(root.length + 1)] = (await readFile(path)).toString("base64");
  }
  return files;
}

/** The hall scenario as `hall-evening`, advanced live to `ms` after the epoch. */
const evening = (ms: bigint): Uint8Array =>
  encodeResource({
    ...(fixtureScenario() as Json),
    name: "hall-evening",
    steps: [advance("span", SECTION_EPOCH + ms, "live", 60000n)],
  } as Json);

/** The replay and skip lines of a run: `{ "<label>": "replay: <reason>" | "skip: <reason>" }`. */
function decisions(stdout: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const match of stdout.matchAll(/^goldens:regenerate: (replay|skip) (.+?): (.+)$/gmu))
    found[match[2]!] = `${match[1]}: ${match[3]}`;
  return found;
}

const units = (verdict: (label: string) => string): Record<string, string> =>
  Object.fromEntries(
    PACKS.flatMap((pack) => [
      `${pack} pack checks`,
      `${pack} scenario ${FIXTURE_SCENARIO}`,
      `${pack} scenario hall-evening`,
    ]).map((label) => [label, verdict(label)]),
  );

it(
  "replays only the goldens whose pack, scenario, reference or simulation code changed, side by side",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "clockgrove-proofs-")));
    const worlds = join(root, "worlds");
    const serial = join(root, "serial");
    const source = join(root, "source");
    const engineSource = join(source, ENGINE_SOURCE);
    const run = (on: string, proofs: string, ...options: string[]) =>
      promisify(execFile)(
        process.execPath,
        [
          join(source, "scripts/regenerate-goldens.mjs"),
          `--worlds=${on}`,
          `--proofs=${join(root, proofs)}`,
          ...options,
        ],
        { cwd: source, maxBuffer: 64 * 1024 * 1024, timeout: RUN_TIMEOUT },
      );
    try {
      await copySources(source);
      const engine = await readFile(engineSource);
      for (const pack of PACKS) {
        await writeFixturePack(worlds, pack);
        await writeFile(join(worlds, pack, "scenarios/hall-evening.json"), evening(480000n));
      }
      await cp(worlds, serial, { recursive: true });

      // Both packs replay side by side; one at a time writes the same bytes.
      const first = await run(worlds, "proofs");
      expect(decisions(first.stdout)).toEqual(units(() => "replay: never proven with this ledger"));
      expect(first.stdout).toMatch(
        /replaying 6 of 6 unit\(s\), \d+ at a time \(limit from \d+ processors/,
      );
      const once = await run(serial, "serial-proofs", "--jobs=1");
      expect(once.stdout).toMatch(/replaying 6 of 6 unit\(s\), 1 at a time/);
      const proven = await snapshot(worlds);
      expect(
        Object.keys(proven)
          .filter((path) => path.includes("goldens/"))
          .sort(),
      ).toEqual(
        PACKS.flatMap((pack) => [
          `${pack}/goldens/hall-day.json`,
          `${pack}/goldens/hall-evening.json`,
        ]),
      );
      expect(await snapshot(serial)).toEqual(proven);

      // Nothing changed: no simulation runs.
      const again = await run(worlds, "proofs");
      expect(decisions(again.stdout)).toEqual(
        units(() => "skip: unchanged since it was last proven"),
      );
      expect(again.stdout).toContain("nothing to replay");
      expect(again.stdout).not.toContain("conformance-run");
      expect(await snapshot(worlds)).toEqual(proven);

      // One world's scenario changed: only that world replays.
      await writeFile(join(worlds, "east/scenarios/hall-evening.json"), evening(600000n));
      const east = await run(worlds, "proofs");
      expect(decisions(east.stdout)).toEqual(
        units((label) =>
          label === "east pack checks" || label === "east scenario hall-evening"
            ? "replay: scenario changed"
            : "skip: unchanged since it was last proven",
        ),
      );
      const changed = await snapshot(worlds);
      expect(changed["east/goldens/hall-evening.json"]).not.toBe(
        proven["east/goldens/hall-evening.json"],
      );

      // A reference edited by hand is replayed and put right; the pack's checks read only which
      // references exist.
      const westDay = join(worlds, "west/goldens/hall-day.json");
      const edited = await readFile(westDay);
      edited[100] = edited[100]! ^ 1;
      await writeFile(westDay, edited);
      const west = await run(worlds, "proofs");
      expect(decisions(west.stdout)).toEqual(
        units((label) =>
          label === "west scenario hall-day"
            ? "replay: reference changed"
            : "skip: unchanged since it was last proven",
        ),
      );
      expect(await snapshot(worlds)).toEqual(changed);

      // Shared engine code changed: every golden replays, none is skipped.
      await writeFile(engineSource, Buffer.concat([engine, Buffer.from("\n// probe\n")]));
      const shared = await run(worlds, "proofs");
      expect(decisions(shared.stdout)).toEqual(units(() => "replay: simulation code changed"));
      expect(await snapshot(worlds)).toEqual(changed);

      // A failure that is no golden mismatch, among replays side by side, changes nothing.
      await writeFile(
        join(worlds, "east/scenarios/hall-day.json"),
        encodeResource(fixtureScenario({ failingAssertion: true })),
      );
      await writeFile(westDay, edited);
      const broken = await snapshot(worlds);
      await expect(run(worlds, "proofs")).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringMatching(
          /other than a golden mismatch:\n {2}- east scenario hall-day \(check scenario-assertions, golden-match\)\n(?: {2}- .*\n)*No file under /,
        ),
      });
      expect(await snapshot(worlds)).toEqual(broken);
    } finally {
      await rm(root, { recursive: true, force: true });
      for (const tree of [worlds, serial])
        for (const pack of PACKS)
          await rm(packOutputsDirectory(join(tree, pack)), { recursive: true, force: true });
    }
  },
  RUN_TIMEOUT * 8,
);
