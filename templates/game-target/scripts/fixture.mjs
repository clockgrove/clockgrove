import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { build } from "esbuild";

const run = promisify(execFile);
export const root = path.resolve(import.meta.dirname, "../../..");
function files(directory) {
  return { pack: path.join(directory, "pack"), artifact: path.join(directory, "artifact.json") };
}

async function buildFixture({ pack, artifact }, ...args) {
  const scratch = await mkdtemp(path.join(tmpdir(), "game-target-fixture-"));
  try {
    const builder = path.join(scratch, "builder.mjs");
    // Transform the simulator graph in one pass instead of loading each TypeScript module in Node.
    await build({
      entryPoints: [path.join(import.meta.dirname, "build-fixture.mjs")],
      outfile: builder,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node24",
      banner: {
        js: 'import { createRequire as makeFixtureRequire } from "node:module"; const require = makeFixtureRequire(import.meta.url);',
      },
    });
    await run(process.execPath, [builder, pack, artifact, ...args], { cwd: root, timeout: 30_000 });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function fixture(directory, sideOn = false) {
  const view = files(directory);
  await buildFixture(view, ...(sideOn ? ["--side-on"] : []));
  return view;
}

export async function fixturePair(directory, sideDirectory) {
  const overhead = files(directory);
  const side = files(sideDirectory);
  await buildFixture(overhead, "--both", side.pack, side.artifact);
  return [overhead, side];
}

export async function fixtureCues(pack) {
  const file = path.join(pack, "presentation.json");
  const presentation = JSON.parse(await readFile(file, "utf8"));
  // A harness authors this table alongside the generated graybox bindings, without renderer code.
  presentation.cues = {
    "movement.completed": {
      highlight: "brief.landmark-3",
      soundCueId: "fixture.arrival",
      caption: "Arrived at the lamp",
    },
  };
  await writeFile(file, JSON.stringify(presentation));
}
