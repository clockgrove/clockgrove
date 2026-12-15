import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
export const root = path.resolve(import.meta.dirname, "../../..");
/** Builds the fixture pack without blocking the event loop, so a caller can overlap it with other work. */
export async function fixture(directory, sideOn = false) {
  const cli = path.join(root, "packages/simulator/cli/clockgrove.mjs");
  const pack = path.join(directory, "pack");
  const artifact = path.join(directory, "artifact.json");
  let briefFile = path.join(root, "worlds/fixture/world-brief.yaml");
  if (sideOn) {
    const checked = JSON.parse(
      (
        await run(process.execPath, [cli, "brief", "check", "--brief", briefFile], {
          cwd: root,
          timeout: 30_000,
          encoding: "utf8",
        })
      ).stdout,
    );
    const brief = checked.result.brief;
    brief.view.camera = "side-on";
    for (const landmark of brief.landmarks) landmark.at[1] = 0;
    briefFile = path.join(directory, "side-on-brief.json");
    await writeFile(briefFile, JSON.stringify(brief));
  }
  for (const args of [
    ["pack", "from-brief", "--brief", briefFile, "--out", pack],
    ["pack", "build", "--pack", pack, "--out", artifact],
  ])
    await run(process.execPath, [cli, ...args], { cwd: root, timeout: 30_000 });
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
