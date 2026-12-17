import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { decodeResource, encodeResource, parseVisitorPolicy } from "@clockgrove/world-pack-sdk";
import { expect, it, onTestFinished } from "vitest";
import { previewSeedProjection, SCENARIO_LIMITS } from "../../src/index.js";
import { type Json, sha256Hex } from "../fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "../fixtures/visitor-world.js";
import { readEnvelope, runExecutable, stableBytes, temporaryDirectory } from "./helpers.js";

const pickup = { kind: "pickup", objectId: "beacon.hammer" };
const north = { kind: "move", exit: "north" };
const up = { kind: "move", exit: "up" };

async function lighthouse(game: unknown, layout: "cyclic" | "trap" | "forward" = "cyclic") {
  const { path, dispose } = await temporaryDirectory();
  onTestFinished(dispose);
  const source = await buildVisitorWorldSource();
  const { manifest, resources } = source;
  const policyPath = "policies/visitors.json";
  const policy = parseVisitorPolicy(decodeResource(resources[policyPath]!, policyPath));
  resources[policyPath] = encodeResource({
    ...policy,
    mobility: {
      ...policy.mobility,
      archetypes: policy.mobility!.archetypes.map((a) =>
        layout !== "forward" && a.id === "beacon.hammer-kind" ? a : { ...a, mobility: "anchored" },
      ),
    },
    spaces: policy.spaces.map((s) => {
      if (layout === "forward")
        return { ...s, exits: s.exits.filter(({ name }) => name === "north" || name === "up") };
      return layout === "trap" && s.id === "beacon.gallery" ? { ...s, exits: [] } : s;
    }),
  });
  manifest.policies.find((p: Json) => p.path === policyPath).sha256 = await sha256Hex(
    resources[policyPath],
  );
  const seed = await previewSeedProjection(source, { sha256: sha256Hex });
  if (!seed.ok) throw new Error(JSON.stringify(seed.error));
  manifest.expectedSeedProjectionHash = seed.value.actual;
  for (const [name, bytes] of Object.entries(resources)) {
    const file = join(path, "resources", name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  await writeFile(join(path, "manifest.json"), encodeResource(manifest));
  await writeFile(join(path, "game.json"), encodeResource(game));
  return async () => {
    const run = await runExecutable(["pack", "winnability", "--pack", path]);
    expect(run.stderr).toBe("");
    const envelope = readEnvelope(run.stdout);
    expect(run.exitCode).toBe(envelope.exitCode);
    return envelope;
  };
}

it("prints a repeatable shortest walkthrough for all required points", async () => {
  const check = await lighthouse(
    {
      points: [
        { id: "charts", when: { kind: "moved", spaceId: "beacon.gallery" } },
        { id: "light", when: { kind: "moved", spaceId: "beacon.tower" } },
      ],
      win: { points: ["charts", "light"] },
    },
    "forward",
  );
  const first = await check();
  expect(first.exitCode).toBe(0);
  expect(first.result).toEqual({ walkthrough: [north, up] });
  expect(stableBytes(await check())).toEqual(stableBytes(first));
});

it("reports the first late arrival with too few turns left to win", async () => {
  const check = await lighthouse({
    points: [
      { id: "tool", when: pickup },
      { id: "light", when: { kind: "moved", spaceId: "beacon.tower" } },
    ],
    win: { points: ["tool", "light"] },
  });
  const failure = await check();
  // From the gallery, south, pickup, north and up require four turns.
  const south = { kind: "move", exit: "south" };
  const loops = (SCENARIO_LIMITS.steps - 4) / 2;
  expect(failure.exitCode).toBe(1);
  expect(failure.refusal?.code).toBe("TRAPPED");
  expect(failure.result).toEqual({
    spaceId: "beacon.gallery",
    step: north,
    route: [...Array(loops).fill([north, south]).flat(), north],
    goals: [],
  });
});

it("identifies an unreachable store goal even with a winning route", async () => {
  const goal = { id: "oil", when: { kind: "moved", spaceId: "beacon.store" } };
  const check = await lighthouse({ points: [goal], win: pickup });
  const failure = await check();
  expect(failure.exitCode).toBe(1);
  expect(failure.refusal?.code).toBe("UNREACHABLE_GOAL");
  expect(failure.result).toEqual({
    spaceId: "beacon.hall",
    step: "start",
    route: [],
    goals: [goal],
  });
});

it("reports the one-way step that strands the player away from the hammer", async () => {
  const check = await lighthouse({ win: pickup }, "trap");
  const failure = await check();
  expect(failure.exitCode).toBe(1);
  expect(failure.refusal?.code).toBe("TRAPPED");
  expect(failure.result).toEqual({
    spaceId: "beacon.gallery",
    step: north,
    route: [north],
    goals: [],
  });
});
