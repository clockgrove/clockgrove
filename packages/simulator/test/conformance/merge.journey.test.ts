import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { buildWorldPack, decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { referenceBytes, scenarioReference } from "../../cli/reference.js";
import { createSimulatorPackPorts } from "../../src/genesis.js";
import { runScenario } from "../../src/scenario/index.js";
import type { Json } from "../fixtures/lamp-hall.js";
import { advance, ports, SECTION_EPOCH } from "../scenario/harness.js";
import { FIXTURE_SCENARIO, writeFixturePack } from "./fixture-pack.js";
import { loadPack } from "./pack-source.js";

const exec = promisify(execFile);
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };

/** Re-runs a scenario document from disk and rewrites its reference, as goldens:regenerate does. */
async function regenerate(dir: string, name: string): Promise<string> {
  const pack = await loadPack(dir);
  const built = await buildWorldPack(pack.source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(`build failed: ${JSON.stringify(built.error)}`);
  const path = `scenarios/${name}.json`;
  const scenario = decodeResource(await readFile(join(dir, path)), path);
  const result = await runScenario(
    { artifact: built.value.artifact, source: pack.source, scenario },
    ports,
  );
  if (!result.ok) throw new Error(`scenario refused: ${JSON.stringify(result.error)}`);
  const bytes = referenceBytes(scenarioReference(result.value.bytes));
  await writeFile(join(dir, `goldens/${name}.json`), bytes);
  return new TextDecoder().decode(bytes);
}

it("merges branches that change different scenarios and conflicts on the same one", async () => {
  const root = await mkdtemp(join(tmpdir(), "clockgrove-merge-"));
  const git = async (...args: string[]) =>
    (await exec("git", ["-c", "commit.gpgsign=false", ...args], { cwd: root, env })).stdout.trim();
  const edit = async (name: string, update: (document: Json) => Json) => {
    const path = join(dir, `scenarios/${name}.json`);
    const document = decodeResource(await readFile(path), path) as Json;
    await writeFile(path, encodeResource(update(document)));
  };
  const span = (ms: bigint) => (document: Json) => ({
    ...document,
    steps: [advance("span", SECTION_EPOCH + ms, "live", 60000n)],
  });
  const dir = join(root, "pack");
  try {
    await git("init", "-q", "-b", "base");
    await git("config", "user.name", "Merge Test");
    await git("config", "user.email", "merge@test.invalid");
    await writeFixturePack(root, "pack");
    await writeFile(
      join(dir, "scenarios/hall-evening.json"),
      encodeResource({
        ...(decodeResource(
          await readFile(join(dir, `scenarios/${FIXTURE_SCENARIO}.json`)),
          "scenario",
        ) as Json),
        name: "hall-evening",
      }),
    );
    const before = {
      day: await regenerate(dir, FIXTURE_SCENARIO),
      evening: await regenerate(dir, "hall-evening"),
    };
    await git("add", "-A");
    await git("commit", "-qm", "base");

    const change = async (branch: string, name: string, ms: bigint) => {
      await git("checkout", "-q", "-b", branch, "base");
      await edit(name, span(ms));
      const reference = await regenerate(dir, name);
      await git("commit", "-qam", branch);
      expect((await git("diff", "--name-only", `base..${branch}`)).split("\n")).toEqual([
        `pack/goldens/${name}.json`,
        `pack/scenarios/${name}.json`,
      ]);
      return reference;
    };
    const a = await change("a", FIXTURE_SCENARIO, 360000n);
    const b = await change("b", "hall-evening", 480000n);
    const c = await change("c", FIXTURE_SCENARIO, 600000n);
    expect(a).not.toBe(before.day);
    expect(b).not.toBe(before.evening);
    expect(c).not.toBe(a);

    await git("checkout", "-q", "a");
    await git("merge", "-q", "--no-edit", "b");
    expect(await readFile(join(dir, `goldens/${FIXTURE_SCENARIO}.json`), "utf8")).toBe(a);
    expect(await readFile(join(dir, "goldens/hall-evening.json"), "utf8")).toBe(b);

    await expect(git("merge", "-q", "--no-edit", "c")).rejects.toThrow();
    expect((await git("diff", "--name-only", "--diff-filter=U")).split("\n")).toContain(
      `pack/goldens/${FIXTURE_SCENARIO}.json`,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 120000);
