import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
export const root = path.resolve(import.meta.dirname, "../../..");
function files(directory) {
  return { pack: path.join(directory, "pack"), artifact: path.join(directory, "artifact.json") };
}

async function buildFixture({ pack, artifact }, ...args) {
  const builder = path.join(import.meta.dirname, "build-fixture.mjs");
  await run(process.execPath, [builder, pack, artifact, ...args], { cwd: root, timeout: 30_000 });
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
