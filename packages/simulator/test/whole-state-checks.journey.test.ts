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
import { behaviorPackOf, createSimulatorPackPorts, seedGenesis } from "../src/index.js";
import { buildLampHallSource, sha256Hex } from "./fixtures/lamp-hall.js";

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
