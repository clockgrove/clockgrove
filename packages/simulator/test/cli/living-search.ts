import { join } from "node:path";
import { expect, onTestFinished } from "vitest";
import { loadPack } from "../conformance/pack-source.js";
import { editVisitorPolicy, writePack } from "../fixtures/winnability.js";
import { REPO_ROOT, readEnvelope, spawnExecutable, temporaryDirectory } from "./helpers.js";

export const expedition = join(import.meta.dirname, "../fixtures/expedition");
export const humming = join(REPO_ROOT, "examples/world-packs/humming-cave");

export async function search(pack: string, args: string[], worst = false) {
  const command = worst ? "winnability-worst-case" : "winnability";
  const run = await spawnExecutable(["pack", command, "--pack", pack, ...args]);
  expect(run.stderr).toBe("");
  const reply = readEnvelope(run.stdout);
  expect(run.exitCode).toBe(reply.exitCode);
  return reply;
}

export async function checkMaterial(pack: string, game: string, shortest: number) {
  const options = ["--game", game, "--search", "shortest"];
  const plain = await search(pack, options);
  expect(plain).toMatchObject({
    status: "ok",
    result: { complete: true, forcedWin: true, reached: ["home"], shortest },
  });
  const { source } = await loadPack(pack);
  source.manifest.facts = [
    { subject: "cave.stone", fact: "material", status: "confirmed", value: "pine" },
  ];
  source.manifest.elementClasses = [{ material: "pine", status: "confirmed", class: "wood" }];
  const dir = await temporaryDirectory();
  onTestFinished(dir.dispose);
  await writePack(dir.path, await editVisitorPolicy(source, (policy) => policy));
  const furnished = await search(dir.path, options);
  expect(furnished.status, furnished.refusal?.message).toBe("ok");
  expect(furnished.result).toEqual(plain.result);
}
