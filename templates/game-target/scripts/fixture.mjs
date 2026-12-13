import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export const root = path.resolve(import.meta.dirname, "../../..");
export function fixture(directory) {
  const cli = path.join(root, "packages/simulator/cli/clockgrove.mjs");
  const pack = path.join(directory, "pack");
  const artifact = path.join(directory, "artifact.json");
  for (const args of [
    [
      "pack",
      "from-brief",
      "--brief",
      path.join(root, "worlds/fixture/world-brief.yaml"),
      "--out",
      pack,
    ],
    ["pack", "build", "--pack", pack, "--out", artifact],
  ])
    execFileSync(process.execPath, [cli, ...args], { cwd: root, timeout: 30_000, stdio: "pipe" });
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
