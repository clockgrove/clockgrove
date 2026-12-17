import { writeFile } from "node:fs/promises";
import path from "node:path";
import "../../../packages/simulator/cli/typescript-hooks.mjs";

// Load the simulator once for the requested views.
const { runCli } = await import("../../../packages/simulator/cli/main.ts");
const { COMMANDS } = await import("../../../packages/simulator/cli/commands/index.ts");

async function run(args) {
  let output;
  const code = await runCli(args, COMMANDS, {
    stdout: (bytes) => {
      output = Buffer.from(bytes).toString("utf8");
    },
    stderr: (text) => process.stderr.write(text),
  });
  if (code !== 0) {
    if (output) process.stderr.write(output);
    process.exit(code);
  }
  return output;
}

async function generate(pack, artifact, sideOn) {
  let briefFile = path.resolve("worlds/fixture/world-brief.yaml");
  if (sideOn) {
    const checked = JSON.parse(await run(["brief", "check", "--brief", briefFile]));
    const brief = checked.result.brief;
    brief.view.camera = "side-on";
    for (const landmark of brief.landmarks) landmark.at[1] = 0;
    briefFile = path.join(path.dirname(pack), "side-on-brief.json");
    await writeFile(briefFile, JSON.stringify(brief));
  }
  await run(["pack", "from-brief", "--brief", briefFile, "--out", pack]);
  await run(["pack", "build", "--pack", pack, "--out", artifact]);
}
const [pack, artifact, view, sidePack, sideArtifact] = process.argv.slice(2);
await generate(pack, artifact, view === "--side-on");
if (view === "--both") await generate(sidePack, sideArtifact, true);
