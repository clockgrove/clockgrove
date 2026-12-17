import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
export const root = path.resolve(import.meta.dirname, "../../..");
/** Builds the fixture pack without blocking the event loop, so a caller can overlap it with other work. */
export async function fixture(directory, sideOn = false) {
  const builder = path.join(import.meta.dirname, "build-fixture.mjs");
  const pack = path.join(directory, "pack");
  const artifact = path.join(directory, "artifact.json");
  await run(process.execPath, [builder, pack, artifact, ...(sideOn ? ["--side-on"] : [])], {
    cwd: root,
    timeout: 30_000,
  });
  return { pack, artifact };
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
