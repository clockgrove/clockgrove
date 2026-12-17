import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { decodeResource, encodeResource, parseVisitorPolicy } from "@clockgrove/world-pack-sdk";
import { expect, it, onTestFinished } from "vitest";
import { readPackDirectory, sdkSource } from "../../cli/pack-source.js";
import { previewSeedProjection, SCENARIO_LIMITS } from "../../src/index.js";
import { type Json, sha256Hex } from "../fixtures/lamp-hall.js";
import { writeLighthouseGame } from "../fixtures/winnability.js";
import { readEnvelope, runExecutable, stableBytes, temporaryDirectory } from "./helpers.js";

const pickup = { kind: "pickup", objectId: "beacon.hammer" };
const north = { kind: "move", exit: "north" };
const up = { kind: "move", exit: "up" };

// The anchored hammer can still strike the desk forever. Keep the one-shot glass strike.
async function disableDeskStrikes(path: string) {
  const source = sdkSource(await readPackDirectory(path));
  const manifest = source.manifest as Json;
  const policyPath = "policies/visitors.json";
  const policy = parseVisitorPolicy(decodeResource(source.resources[policyPath]!, policyPath));
  const bytes = encodeResource({
    ...policy,
    entities: policy.entities.map((item) => {
      if (item.id !== "beacon.desk") return item;
      const { visitorUses: _visitorUses, ...desk } = item;
      return desk;
    }),
  });
  manifest.policies.find((p: Json) => p.path === policyPath).sha256 = await sha256Hex(bytes);
  const resources = { ...source.resources, [policyPath]: bytes };
  const seed = await previewSeedProjection({ ...source, resources }, { sha256: sha256Hex });
  if (!seed.ok) throw new Error(JSON.stringify(seed.error));
  manifest.expectedSeedProjectionHash = seed.value.actual;
  await writeFile(join(path, "resources", policyPath), bytes);
  await writeFile(join(path, "manifest.json"), encodeResource(manifest));
}

async function lighthouse(
  game: unknown,
  layout: "cyclic" | "trap" | "forward" | "forward-with-desk-strikes" = "cyclic",
) {
  const { path, dispose } = await temporaryDirectory();
  onTestFinished(dispose);
  await writeLighthouseGame(
    path,
    game,
    layout === "forward-with-desk-strikes" ? "forward" : layout,
  );
  if (layout === "forward") await disableDeskStrikes(path);
  return async () => {
    const run = await runExecutable(["pack", "winnability", "--pack", path]);
    expect(run.stderr).toBe("");
    const envelope = readEnvelope(run.stdout);
    expect(run.exitCode).toBe(envelope.exitCode);
    return envelope;
  };
}

it("prints a repeatable shortest walkthrough for all required points", async () => {
  const game = {
    points: [
      { id: "charts", when: { kind: "moved", spaceId: "beacon.gallery" } },
      { id: "light", when: { kind: "moved", spaceId: "beacon.tower" } },
    ],
    win: { points: ["charts", "light"] },
  };
  const check = await lighthouse(game, "forward");
  const first = await check();
  expect(first.exitCode).toBe(0);
  expect(first.result).toEqual({ walkthrough: [north, up] });
  expect(stableBytes(await check())).toEqual(stableBytes(first));

  const withStrikes = await lighthouse(game, "forward-with-desk-strikes");
  const trapped = await withStrikes();
  const strike = { kind: "use", use: "strike", toolId: "beacon.hammer", targetId: "beacon.desk" };
  expect(trapped.exitCode).toBe(1);
  expect(trapped.refusal?.code).toBe("TRAPPED");
  expect(trapped.result).toEqual({
    spaceId: "beacon.hall",
    step: strike,
    route: Array(SCENARIO_LIMITS.steps - 1).fill(strike),
    goals: [],
  });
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
