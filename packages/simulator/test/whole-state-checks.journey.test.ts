import { cp } from "node:fs/promises";
import { join } from "node:path";
import type { WorldState } from "@clockgrove/domain";
import {
  LiveWorld,
  observeWholeWorldChecks,
  openLiveWorld,
  WholeWorldRefused,
  worldStateChecks,
} from "@clockgrove/kernel";
import { buildWorldPack, validateWorldPack } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { packBuildCommand } from "../cli/commands/pack.js";
import { packPorts } from "../cli/ports.js";
import { behaviorPackOf, createSimulatorPackPorts, seedGenesis } from "../src/index.js";
import { REPO_ROOT, temporaryDirectory } from "./cli/helpers.js";
import { buildLampHallSource, sha256Hex } from "./fixtures/lamp-hall.js";
import { hall, rain, runOk, scenario } from "./scenario/harness.js";

// An act on a place checks only its place (#1964). Every check that reads a world's state still runs
// over the whole of it: when a pack's seed world is built, which is the seed run a world's birth
// runs too, and when an owner opens its live world on a restart.

const ports = { sha256: sha256Hex };

async function seeded() {
  const source = await buildLampHallSource();
  const packPorts = createSimulatorPackPorts(ports);
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const validated = await validateWorldPack(source, packPorts);
  if (!validated.ok) throw new Error(JSON.stringify(validated.error));
  const pack = behaviorPackOf(validated.value, built.value.artifact);
  if (pack === null) throw new Error("the fixture declares a behaviour policy");
  return { source, artifact: built.value.artifact, pack };
}

/** Each check run while `run` runs, with the number of things it ran over. */
function observed(run: () => unknown): Map<string, number> {
  const seen = new Map<string, number>();
  const stop = observeWholeWorldChecks((check, things) => seen.set(check, things));
  try {
    run();
  } finally {
    stop();
  }
  return seen;
}

/** Each check run while `run` runs and settles, with the number of things it ran over. */
async function observedAsync(run: () => Promise<unknown>): Promise<Map<string, number>> {
  const seen = new Map<string, number>();
  const stop = observeWholeWorldChecks((check, things) => seen.set(check, things));
  try {
    await run();
  } finally {
    stop();
  }
  return seen;
}

it("every state check runs over the whole seeded world when a pack is built and a world is born", async () => {
  const { source, artifact } = await seeded();
  const checks = worldStateChecks();
  // The world's own checks and the policy's are all among them.
  expect(checks).toEqual(
    expect.arrayContaining([
      "input.state-valid",
      "input.decision-queue",
      "world.state-valid@1",
      "world.entity-budget-and-pinned-archetypes@1",
      "ecology.state-matches-policy@1",
      "wellbeing.state-matches-policy@1",
      "lifecycle.state-matches-policy@1",
    ]),
  );
  let result: Awaited<ReturnType<typeof seedGenesis>> | undefined;
  const seen = new Map<string, number>();
  const stop = observeWholeWorldChecks((check, things) => seen.set(check, things));
  try {
    result = await seedGenesis({ artifact, source }, ports);
  } finally {
    stop();
  }
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  const things = (result.value.bundle.state as WorldState).entities.length;
  expect(seen).toEqual(new Map(checks.map((check) => [check, things])));
});

it("a restart opens its live world only once every state check passed over the whole of it", async () => {
  const { source, artifact, pack } = await seeded();
  const result = await seedGenesis({ artifact, source }, ports);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  const state = result.value.bundle.state as WorldState;
  const schedules = result.value.bundle.schedules as readonly unknown[];
  const snapshot = [...LiveWorld.from(state).rows()];

  let opened: LiveWorld | undefined;
  const seen = observed(() => {
    opened = openLiveWorld(snapshot, pack, schedules);
  });
  expect(seen).toEqual(new Map(worldStateChecks().map((check) => [check, state.entities.length])));
  expect(opened!.fingerprint).toBe(LiveWorld.from(state).fingerprint);

  // A thing of an archetype the pack does not pin: its rows build, and an act on another place,
  // which checks only that place, would not read it; the restart refuses it.
  const { needs: _needs, ...sample } = state.entities[0]!;
  const stray = { ...sample, objectId: "stray", archetypeId: "stray@1" };
  const strayed = LiveWorld.from({ ...state, entities: [...state.entities, stray] } as WorldState);
  const broken = [...strayed.rows()];
  const at = strayed.state.entities.findIndex((entity) => entity.objectId === "stray");
  let refused: unknown;
  try {
    openLiveWorld(broken, pack, schedules);
  } catch (error) {
    refused = error;
  }
  expect(refused).toBeInstanceOf(WholeWorldRefused);
  expect((refused as WholeWorldRefused).refusal).toEqual({
    code: "precondition-failed",
    path: `state.entities[${at}].archetypeId`,
    check: "world.entity-budget-and-pinned-archetypes@1",
  });
});

it("pack build runs every state check over the whole seed world before it writes the artifact", async () => {
  const scratch = await temporaryDirectory();
  try {
    const directory = join(scratch.path, "fixture");
    await cp(join(REPO_ROOT, "worlds/fixture"), directory, { recursive: true });
    let refusal: unknown = "not run";
    const seen = await observedAsync(async () => {
      const built = await packBuildCommand(packPorts).run({
        "--pack": directory,
        "--out": join(scratch.path, "fixture.artifact"),
      });
      refusal = built.refusal;
    });
    expect(refusal).toBeNull();
    expect([...seen.keys()].sort()).toEqual([...new Set(worldStateChecks())].sort());
  } finally {
    await scratch.dispose();
  }
});

/** The hall's clock at birth, in ms: its epoch. */
const BORN_AT = 100_000n;

/**
 * The Section Hall with no behaviour policy; its keepers' needs were last integrated at `needsAt`,
 * the child's at `childAt`.
 */
async function policyFreeHall(needsAt = BORN_AT, childAt = needsAt) {
  return hall({
    edit: ({ docs, manifest }) => {
      delete docs["policies/behavior.json"];
      for (const path of Object.keys(docs)) if (path.startsWith("cognition/")) delete docs[path];
      manifest.cognitiveSeeds = [];
      manifest.policies = (manifest.policies as { id: string }[]).filter(
        (entry) => entry.id !== "sec.behavior",
      );
      const needs = docs["traits/needs.json"] as {
        components: Record<string, { state: Record<string, unknown> }>;
      };
      const state = needs.components["clockgrove.needs"]!.state;
      state.integratedAt = needsAt;
      if (childAt !== needsAt)
        (docs["actors/child.json"] as { overrides: unknown[] }).overrides.push({
          type: "clockgrove.needs",
          version: 1,
          state: { ...state, integratedAt: childAt },
        });
    },
  });
}

it("a world with no behaviour policy is born only once the checks that read no policy pass whole", async () => {
  const { source, artifact } = await policyFreeHall();
  let result: Awaited<ReturnType<typeof seedGenesis>> | undefined;
  const seen = await observedAsync(async () => {
    result = await seedGenesis({ artifact, source }, ports);
  });
  if (!result?.ok) throw new Error(JSON.stringify(result?.error));
  const state = result.value.bundle.state as WorldState;
  const things = state.entities.length;
  expect(things).toBeGreaterThan(0);
  expect(state.simulationTime).toBe(BORN_AT);
  expect(state.entities.some((entity) => entity.needs !== undefined)).toBe(true);
  const checks = worldStateChecks({ policyFree: true });
  // Each registered check says whether it reads the policy; those that read only the state run.
  expect(checks).toEqual(
    expect.arrayContaining([
      "input.state-valid",
      "world.entity-budget-and-pinned-archetypes@1",
      "world.actor-bound@1",
      "world.needs-integrated-through-now@1",
    ]),
  );
  expect(checks).not.toContain("world.need-remainders-within-denominator@1");
  expect(seen).toEqual(new Map(checks.map((check) => [check, things])));
});

it("a world with no behaviour policy whose keeper's needs are behind its clock is refused at birth by name", async () => {
  // It runs no acts, so nothing would ever integrate the child's needs up to the clock.
  const { source, artifact } = await policyFreeHall(BORN_AT, 0n);
  const result = await seedGenesis({ artifact, source }, ports);
  expect(result.ok ? null : result.error).toMatchObject({ code: "INVALID_INITIAL_STATE" });
  expect(JSON.stringify(result.ok ? null : result.error)).toContain(
    "world.needs-integrated-through-now@1",
  );
});

it("a world with no behaviour policy whose keepers' needs run ahead of its clock is refused at birth", async () => {
  // The hall is born at 100,000 ms; its keepers' needs claim to be integrated past that. The
  // domain refuses such a state as it is built, before `world.needs-integrated-through-now@1`
  // (which the born world above runs) could name it.
  const { source, artifact } = await policyFreeHall(200_000n);
  const result = await seedGenesis({ artifact, source }, ports);
  expect(result.ok ? null : result.error).toMatchObject({ code: "INVALID_INITIAL_STATE" });
});

it("a scenario's restart, its last step, opens the restored world with every check and its decision queue", async () => {
  const { artifact, source } = await hall({ rules: true });
  /** How many times each check runs over a run of `steps`. */
  const counted = async (steps: readonly unknown[]): Promise<Map<string, number>> => {
    const counts = new Map<string, number>();
    const stop = observeWholeWorldChecks((check) =>
      counts.set(check, (counts.get(check) ?? 0) + 1),
    );
    try {
      await runOk({ artifact, source, scenario: scenario({ steps }) });
    } finally {
      stop();
    }
    return counts;
  };
  const without = await counted([rain("rain", 3000)]);
  const withRestart = await counted([rain("rain", 3000), { kind: "restart", key: "restart" }]);
  const checks = worldStateChecks();
  expect(checks).toContain("input.decision-queue");
  // The restart runs each check once more, the decision queue's included, before it reports.
  const once = new Map<string, number>();
  for (const check of checks) once.set(check, (once.get(check) ?? 0) + 1);
  const added = new Map(
    [...withRestart].map(([check, count]) => [check, count - (without.get(check) ?? 0)]),
  );
  expect(added).toEqual(once);
});
