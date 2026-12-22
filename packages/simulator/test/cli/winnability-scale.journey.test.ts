import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it, onTestFinished } from "vitest";
import { loadPack } from "../conformance/pack-source.js";
import { editVisitorPolicy } from "../fixtures/winnability.js";
import { readEnvelope, runExecutable, temporaryDirectory } from "./helpers.js";

const orchard = "packages/simulator/test/fixtures/orchard";
const move = (exit: string) => ({ kind: "move", exit });

async function winnability(pack: string, ...options: string[]) {
  const run = await runExecutable(["pack", "winnability", "--pack", pack, ...options]);
  expect(run.stderr).toBe("");
  const envelope = readEnvelope(run.stdout);
  expect(run.exitCode).toBe(envelope.exitCode);
  return envelope;
}

it("finds the shortest win through a nine-room orchard with loops", async () => {
  const run = await winnability(orchard);
  expect(run.exitCode).toBe(0);
  expect(run.result).toEqual({
    walkthrough: ["east", "east", "south", "west", "west", "south", "east", "east"].map(move),
  });
});

it("reports the shortest route into a well with no way out", async () => {
  const { source } = await loadPack(join(import.meta.dirname, "../fixtures/orchard"));
  const { manifest, resources } = await editVisitorPolicy(source, (policy) => ({
    ...policy,
    spaces: policy.spaces.map((s) => (s.id === "orchard.well" ? { ...s, exits: [] } : s)),
  }));
  const { path, dispose } = await temporaryDirectory();
  onTestFinished(dispose);
  await writeFile(join(path, "manifest.json"), encodeResource(manifest));
  for (const [name, bytes] of Object.entries(resources)) {
    const file = join(path, "resources", name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  const failure = await winnability(path);
  expect(failure.exitCode).toBe(1);
  expect(failure.refusal?.code).toBe("TRAPPED");
  expect(failure.result).toEqual({
    spaceId: "orchard.well",
    step: move("south"),
    route: [move("south")],
    goals: [],
  });
});

it("refuses a world with more positions than its limit", async () => {
  for (const [pack, limit] of [
    [orchard, 20],
    ["packages/simulator/test/fixtures/expedition", 100],
  ] as const) {
    const failure = await winnability(pack, "--max-positions", String(limit));
    expect(failure.exitCode).toBe(1);
    expect(failure.status).toBe("failed");
    expect(failure.refusal?.code).toBe("TOO_LARGE");
    expect(failure.result).toEqual({ positions: limit });
  }
});
