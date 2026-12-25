// test-tier: 0
// test-seconds: 0.5
// test-claim: A character's own act needs it alive, its call reaches whoever is in earshot at that
//   moment, whatever it perceives it perceives from where it has walked to, and its death ends its
//   exchanges

import type { ObjectId, SimTimeMs } from "@clockgrove/contracts";
import { createWorldState, openExchanges, type WorldState } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { executeWorldKernel, type WorldKernelInput, worldPerceptions } from "../src/index.js";
import { FOUNDERS_SPEC, lifeChain, lifeWorld } from "./lifecycle.scenario.js";
import { movementInput, mover, spatialFixture, startPayload, toPose } from "./spatial.scenario.js";

const talker = { conversationMode: "cognitive" } as object;
const REFUSED = "input.attribution";

const actAs = (base: WorldKernelInput, actorId: string, type: string, payload: object) => {
  if (base.input.kind !== "command") throw new Error("command fixture required");
  const by = { effectiveActorId: actorId };
  const command = {
    ...base.input.command,
    attribution: { ...base.input.command.attribution, ...by },
  };
  const input = movementInput(
    { ...base, attribution: { ...base.attribution, ...by }, input: { kind: "command", command } },
    type,
    { schemaVersion: 1, ...payload },
    `${actorId}-acts`,
  );
  return (byCharacter: boolean) => {
    const outcome = executeWorldKernel(
      { ...input, ...(byCharacter && { byCharacter }) } as WorldKernelInput,
      { mode: "test" },
    );
    return outcome.ok ? "accepted" : outcome.error.path;
  };
};

/** Everyone in the room perceives by `modality`, up to a metre away. */
const within = (modality: string) => ({
  policyVersion: "near@1",
  actors: ["idler", "walker"],
  modality,
  modalities: {},
  policy: {
    version: 3,
    modalities: [{ modality, range: 1000 }],
    access: [],
    attention: [],
    occlusions: [],
    subscribers: [],
    viewers: [],
  },
});

it("ends a character's exchanges with its life", async () => {
  const world = await lifeWorld({ ...FOUNDERS_SPEC, founderBornAt: { "a-resident": -2000 } });
  const exchanges = ["a-resident", "b-resident"].map((actorId) => ({
    actorId: actorId as ObjectId,
    personaId: "player",
    until: 60_000n as SimTimeMs,
  }));
  const talking = createWorldState({ ...world.state, exchanges });
  const run = lifeChain({ ...world, state: talking }, "death", 10_001n);
  expect(run.events.map(({ type }) => type)).toContain("lifecycle.died");
  expect(openExchanges(run.world.state).map(({ actorId }) => actorId)).toEqual(["b-resident"]);
});

it("refuses the acts of a character that has died, even those the world itself may do", async () => {
  const ends = ["den-mouth", "fence-gap"].map((anchorId) => ({ kind: "anchor", anchorId }));
  const base = await spatialFixture([
    mover("dead", [0n, 0n], { ...talker, lifecycle: { status: "dead" } }),
    mover("gate", [0n, 0n], { portal: { status: "open", endpoints: ends } } as never),
    mover("living", [0n, 0n], talker),
  ]);
  const shuts = (actorId: string) => actAs(base, actorId, "portal.close", { portalId: "gate" });
  expect([shuts("dead")(true), shuts("dead")(false)]).toEqual([REFUSED, REFUSED]);
  expect([shuts("living")(true), shuts("clockgrove:rule")(false)]).toEqual([
    "accepted",
    "accepted",
  ]);
  const rains = (actorId: string) =>
    actAs(base, actorId, "world.weather.set", { schemaVersion: 2, rainIntensity: 5 });
  expect([rains("dead")(true), rains("evicted")(true)]).toEqual([REFUSED, REFUSED]);
  expect(rains("living")(true)).toBe("accepted");
});

it("carries a call to where its listener has walked, not to where the walk began", async () => {
  const base = await spatialFixture([
    mover("caller", [0n, 0n], talker),
    mover("walker", [0n, 0n], talker),
    mover("idler", [0n, 0n], talker),
  ]);
  const walk = startPayload("walker", toPose(8000n, 0n), {
    observeUntil: base.partition.state.simulationTime,
  });
  const started = executeWorldKernel(movementInput(base, "movement.start", walk), { mode: "test" });
  if (!started.ok) throw new Error(JSON.stringify(started.error));
  // Two seconds on, it is four metres off, though the state keeps the pose it set out from.
  const state = createWorldState({
    ...started.result.state,
    simulationTime: (started.result.state.simulationTime + 2000n) as SimTimeMs,
  });
  expect(state.entities.map(({ pose }) => pose.coordinates[0])).toEqual([0n, 0n, 0n]);
  const source = {
    eventId: "call",
    commandId: "call",
    kernelEvent: {
      ...started.result.events[0]!,
      simulationTime: state.simulationTime,
      type: "character.called",
      payload: { objectId: "caller", text: "Wait!" },
    } as never,
  };
  const heard = worldPerceptions(state, [source], within("sound"));
  expect(new Set(heard.map(({ draft }) => draft.actorId))).toEqual(new Set(["idler"]));
});

it("shows a walk's stop and start to whoever is near by then, not to who has walked off", async () => {
  const base = await spatialFixture([
    mover("seeker", [0n, -5000n], talker),
    mover("walker", [4000n, -5000n], talker),
    mover("idler", [4000n, -5000n], talker),
  ]);
  const { simulationTime } = base.partition.state;
  const run = (state: WorldState, type: string, payload: object) => {
    const partition = { ...base.partition, revision: state.revision, state };
    const outcome = executeWorldKernel(
      movementInput({ ...base, partition }, type, { schemaVersion: 1, ...payload }, `${type}-now`),
      { mode: "test" },
    );
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
    return outcome.result;
  };
  const walk = (objectId: string, x: bigint, y: bigint, observeUntil = simulationTime) =>
    startPayload(objectId, toPose(x, y), { observeUntil });
  const seeking = run(base.partition.state, "movement.start", walk("seeker", 8000n, -5000n));
  const walking = run(seeking.state, "movement.start", walk("walker", 4000n, -13000n));
  // Two seconds on, the seeker is beside the idler, and the walker who set out from there is gone.
  const at = (simulationTime + 2000n) as SimTimeMs;
  const before = createWorldState({ ...walking.state, simulationTime: at });
  const stopped = run(before, "movement.interrupt", { objectId: "seeker", at });
  const started = run(stopped.state, "movement.start", walk("seeker", 8000n, -5000n, at));
  const seen = worldPerceptions(
    before,
    [...stopped.events, ...started.events].map((kernelEvent, index) => ({
      eventId: `event-${index}`,
      commandId: "walks",
      kernelEvent,
    })),
    within("sight"),
  );
  const observers = (type: string) =>
    new Set(
      seen
        .filter(
          ({ draft }) => (draft.payload as { sourceEventType?: string }).sourceEventType === type,
        )
        .map(({ draft }) => draft.actorId),
    );
  expect(observers("movement.interrupted")).toEqual(new Set(["idler"]));
  expect(observers("movement.started")).toEqual(new Set(["idler"]));
});
