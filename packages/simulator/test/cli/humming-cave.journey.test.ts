import { expect, it, onTestFinished } from "vitest";
import { writeHummingCave } from "../fixtures/humming-cave.js";
import { readEnvelope, runExecutable, temporaryDirectory } from "./helpers.js";

async function cave() {
  const { path, dispose } = await temporaryDirectory();
  onTestFinished(dispose);
  await writeHummingCave(path);
  return path;
}

it("proves the humming cave winnable for two visitors, whoever leaves with the lantern or the stone", async () => {
  const path = await cave();
  const run = await runExecutable(["pack", "winnability", "--pack", path]);
  expect(run.stderr).toBe("");
  const { exitCode, result } = readEnvelope(run.stdout);
  expect(exitCode).toBe(0);
  expect(result).toMatchObject({ visitors: 2 });
});
