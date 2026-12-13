import { decodeSelectionAction } from "@clockgrove/contracts";
import {
  createWorldState,
  fixedPoint,
  personalitySchema,
  ROUTINE_REPERTOIRE_KINDS,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import {
  canonicalSerialize,
  executeWorldKernel,
  initializeNamedRandomStreams,
  replayUtilityCounterfactual,
  type WorldKernelInput,
} from "../src/index.js";
import { decisionsMaterial, food, shelter, utilityWorld, WITH } from "./decisions.scenario.js";
import { advanceInput, type EnvironmentWorld } from "./environment.scenario.js";
import { movementInput, startPayload } from "./spatial.scenario.js";

async function household(kind?: string) {
  const world = await utilityWorld(
    WITH({
      actors: [
        ["left", null],
        ["right", null],
      ],
      located: ["den-a", "den-a"],
      items: [shelter("den-a", [0, 0]), shelter("den-b", [2000, 0]), food("place", [3000, 0], 100)],
      hungerPerInterval: 0,
    }),
  );
  const policy = world.template.pack.pack.policy;
  const state = createWorldState({
    ...world.state,
    entities: world.state.entities.map((entity) =>
      entity.needs === undefined
        ? entity
        : {
            ...entity,
            personality: personalitySchema.parse({
              traits: [],
              preferences: entity.objectId === "left" ? ["den-b"] : ["den-a"],
              aversions: [],
              communicationStyle: "plain",
            }),
          },
    ),
  });
  const result = {
    ...world,
    state,
    template: {
      ...world.template,
      retainUtilityInputs: true as const,
      pack: {
        ...world.template.pack,
        pack: {
          ...world.template.pack.pack,
          policy: {
            ...policy,
            utility: {
              ...policy.utility!,
              repertoire: {
                schemaVersion: 1 as const,
                choiceStream: "routine-choice",
                timingStream: "routine-time",
                timingJitterMs: 127n,
                routines: ROUTINE_REPERTOIRE_KINDS.map((name) => ({
                  kind: name,
                  weight: name === kind ? 10000 : 1,
                  durationMs: 3000n,
                })),
              },
            },
          },
        },
      },
      randomState: initializeNamedRandomStreams({ version: 1, seed: "household-routines-v1" }, [
        "behavior",
        "routine-choice",
        "routine-time",
      ]),
    },
  };
  return {
    ...result,
    template: {
      ...result.template,
      policies: { ...world.template.policies, policy: result.template.pack.pack.policy },
    },
  };
}

function run(world: EnvironmentWorld, maxInputs: number, target = 12000n) {
  let input: WorldKernelInput = advanceInput(world, "routines", target, maxInputs);
  const events = [];
  const traces = [];
  const captures = [];
  for (let call = 0; call < 200; call++) {
    const result = executeWorldKernel(input, { mode: "test" });
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    const value = result.result;
    events.push(...value.events);
    traces.push(
      ...value.decisionDrafts
        .filter((draft) => draft.kind === "routine")
        .map((draft) => draft.decision),
    );
    captures.push(...(value.utilityInputs ?? []));
    if (value.complete)
      return {
        events,
        traces,
        captures,
        state: value.state,
        schedules: value.schedules,
        random: value.updatedRandomState,
      };
    input = {
      ...input,
      partition: { ...input.partition, revision: value.state.revision, state: value.state },
      simulationTime: value.state.simulationTime,
      schedules: value.schedules,
      randomState: value.updatedRandomState,
      ...(value.continuation === undefined ? {} : { continuation: value.continuation }),
    };
  }
  throw new Error("routine continuation did not finish");
}

it("pins seeded 3060ms and 3078ms routine deadlines, preferred dens and exact continuation replay", async () => {
  const world = await household();
  const first = run(world, 1024);
  expect(canonicalSerialize(run(world, 1024))).toBe(canonicalSerialize(first));
  const split = run(world, 1);
  expect(canonicalSerialize(decisionsMaterial(split.events))).toBe(
    canonicalSerialize(decisionsMaterial(first.events)),
  );
  expect(canonicalSerialize(split.random)).toBe(canonicalSerialize(first.random));
  expect(canonicalSerialize(split.schedules)).toBe(canonicalSerialize(first.schedules));
  expect(
    first.traces.slice(0, 2).map((trace) => [trace.objectId, trace.selectedAction.kind]),
  ).toEqual([
    ["left", "leave-den"],
    ["right", "groom"],
  ]);
  expect(first.traces[0]!.randomDraws.map((draw) => [draw.stream, draw.drawIndex])).toEqual([
    ["routine-choice", 0n],
    ["routine-time", 0n],
  ]);
  expect(first.random["routine-choice"]!.draws).toBe(BigInt(first.traces.length));
  expect(first.random["routine-time"]!.draws).toBe(BigInt(first.traces.length));
  expect(first.random.behavior!.draws).toBe(0n);
  expect(first.traces.slice(2, 4).map((trace) => [trace.objectId, trace.simulationTime])).toEqual([
    ["left", 3060n],
    ["right", 3078n],
  ]);
  expect(first.events.filter((event) => event.type === "resource.consumed")).toEqual([]);
  for (const kind of ROUTINE_REPERTOIRE_KINDS) {
    const variant = await household(kind);
    const result = run(variant, 1024, 6000n);
    const matching = result.traces.find((trace) => trace.selectedAction.kind === kind);
    expect(matching?.selectedAction.kind).toBe(kind);
    expect(
      decodeSelectionAction(
        {
          ...matching!.selectedAction,
          targetObjectId: matching!.selectedAction.targetObjectId ?? null,
        },
        "routine",
      ).kind,
    ).toBe(kind);
    if (kind === "return-den") expect(matching!.selectedAction.targetObjectId).toBe("den-b");
    if (kind === "leave-den")
      expect(
        result.events
          .filter((event) => event.type === "location.changed")
          .map((event) => [event.payload.objectId, event.payload.locationId]),
      ).toContainEqual(["left", null]);
  }
  const captured = first.captures[0]!;
  const replay = replayUtilityCounterfactual(captured, first.traces[0]!, [
    { kind: "need", need: "hunger", value: 0 },
  ]);
  expect(replay.status).toBe("compared");
  const missing = executeWorldKernel(
    { ...advanceInput(world, "missing-stream", 1000n), randomState: {} },
    { mode: "test" },
  );
  expect(missing).toMatchObject({
    ok: false,
    error: { code: "invalid-input", path: "randomState.routine-choice" },
  });
});

it("limits routine destinations to perceived or effective known places and records sight", async () => {
  for (const kind of ["investigate", "leave-den", "return-den"]) {
    const seeded = await household(kind);
    const initial = {
      ...seeded,
      state: createWorldState({
        ...seeded.state,
        entities: seeded.state.entities.map((entity) => {
          if (entity.objectId !== "place") return entity;
          const { resource: _resource, ...place } = entity;
          return place;
        }),
      }),
    };
    const hiddenId = kind === "return-den" ? "den-b" : "place";
    const hidden = {
      ...initial,
      state: createWorldState({
        ...initial.state,
        entities: initial.state.entities.map((entity) =>
          entity.objectId === hiddenId
            ? {
                ...entity,
                pose: { ...entity.pose, coordinates: [fixedPoint(4000n), fixedPoint(0n)] },
              }
            : entity,
        ),
      }),
    };
    const unknown = run(hidden, 1024, 1n).traces[0]!;
    expect(
      unknown.candidates.filter(
        (candidate) =>
          candidate.action.kind === kind && candidate.action.targetObjectId === hiddenId,
      ),
    ).toEqual([]);
    const actor = hidden.state.entities.find((entity) => entity.objectId === "left")!;
    const target = hidden.state.entities.find((entity) => entity.objectId === hiddenId)!;
    const known = {
      ...hidden,
      template: {
        ...hidden.template,
        learnedCognition: {
          schemaVersion: 1 as const,
          source: "learned" as const,
          entries: [
            {
              ref: "learned:episode:place",
              kind: "memory" as const,
              actorId: actor.objectId,
              targetObjectId: target.objectId,
              value: 0,
              effectiveAt: initial.state.simulationTime,
            },
          ],
        },
      },
    };
    const remembered = run(known, 1024, 1n).traces[0]!;
    expect(remembered.selectedAction).toEqual({ kind, targetObjectId: hiddenId });
    expect(
      remembered.candidates.find((candidate) => candidate.action.kind === kind)?.features,
    ).toMatchObject({ perceived: 0n, remembered: 10000n, expectation: 0n });
    expect(remembered.memoryRefs).toEqual(["learned:episode:place"]);
    const visible = run(initial, 1024, 1n).traces[0]!;
    expect(visible.selectedAction).toEqual({ kind, targetObjectId: hiddenId });
    expect(
      visible.candidates.find((candidate) => candidate.action.kind === kind)?.features.perceived,
    ).toBe(10000n);
    expect(visible.perceptionRefs).toContain(`perceived:${hiddenId}@0`);
  }
});

it("preserves target ObjectId order for prefix-related perception references", async () => {
  const world = await utilityWorld(
    WITH({
      actors: [["left", null]],
      items: [shelter("den", [0, 0]), food("den-stash", [1000, 0], 100)],
      hungerPerInterval: 0,
    }),
  );
  const authored = await household("investigate");
  for (const enabled of [false, true]) {
    const policy = world.template.pack.pack.policy;
    const configured = {
      ...policy,
      utility: {
        ...policy.utility!,
        ...(enabled ? { repertoire: authored.template.pack.pack.policy.utility!.repertoire! } : {}),
      },
    };
    const fixture = {
      ...world,
      template: {
        ...world.template,
        pack: { ...world.template.pack, pack: { ...world.template.pack.pack, policy: configured } },
        policies: { ...world.template.policies, policy: configured },
        randomState: authored.template.randomState,
      },
    };
    expect(run(fixture, 1024, 1n).traces[0]!.perceptionRefs).toEqual([
      "perceived:den@0",
      "perceived:den-stash@0",
    ]);
  }
});

it("leaves only beyond the current den cover when its centre is out of sight", async () => {
  const world = await household("leave-den");
  for (const destination of [3000n, -2000n]) {
    const fixture = {
      ...world,
      state: createWorldState({
        ...world.state,
        entities: world.state.entities.map((entity) =>
          entity.objectId === "den-a"
            ? {
                ...entity,
                pose: { ...entity.pose, coordinates: [fixedPoint(4000n), fixedPoint(0n)] },
                shelter: { ...entity.shelter!, coverRadius: fixedPoint(5000n) },
              }
            : entity.objectId === "place"
              ? {
                  ...entity,
                  pose: { ...entity.pose, coordinates: [fixedPoint(destination), fixedPoint(0n)] },
                }
              : entity,
        ),
      }),
    };
    const result = run(fixture, 1024, 6000n);
    const first = result.traces.slice(0, 2);
    expect(first.map((trace) => trace.objectId)).toEqual(["left", "right"]);
    for (const trace of first) {
      expect(trace.perceptionRefs).not.toContain("perceived:den-a@0");
      const departures = trace.candidates.filter(
        (candidate) => candidate.action.kind === "leave-den",
      );
      expect(departures.map((candidate) => candidate.action.targetObjectId)).toEqual(
        destination === 3000n ? [] : ["place"],
      );
    }
    if (destination === -2000n)
      expect(
        result.events
          .filter((event) => event.type === "location.changed")
          .map((event) => [event.payload.objectId, event.payload.locationId]),
      ).toContainEqual(["left", null]);
  }
});

it("retains memory evidence for unchosen alternatives that change the destination pool", async () => {
  const world = await household("investigate");
  const place = world.state.entities.find((entity) => entity.objectId === "place")!;
  const fixture = {
    ...world,
    state: createWorldState({
      ...world.state,
      entities: [
        ...world.state.entities,
        { ...place, objectId: "place-b" as typeof place.objectId },
        {
          ...place,
          objectId: "a-water" as typeof place.objectId,
          pose: { ...place.pose, coordinates: [fixedPoint(4000n), fixedPoint(0n)] },
          resource: { kind: "water", quantity: 0 },
        },
      ],
    }),
  };
  const unknown = run(fixture, 1024, 1n).traces[0]!;
  const remembered = run(
    {
      ...fixture,
      template: {
        ...fixture.template,
        learnedCognition: {
          schemaVersion: 1,
          source: "learned",
          entries: [
            {
              ref: "learned:episode:empty-water",
              kind: "memory",
              actorId: fixture.state.entities.find((entity) => entity.objectId === "left")!
                .objectId,
              targetObjectId: fixture.state.entities.find(
                (entity) => entity.objectId === "a-water",
              )!.objectId,
              value: 0,
              effectiveAt: fixture.state.simulationTime,
            },
          ],
        },
      },
    },
    1024,
    1n,
  ).traces[0]!;
  expect(unknown.selectedAction).toEqual({ kind: "investigate", targetObjectId: "place-b" });
  expect(remembered.selectedAction).toEqual({ kind: "investigate", targetObjectId: "place" });
  expect(remembered.randomDraws).toEqual(unknown.randomDraws);
  expect(remembered.memoryRefs).toEqual(["learned:episode:empty-water"]);
});

it("excludes moving destinations so their movement can be interrupted", async () => {
  const world = await household("investigate");
  const place = world.state.entities.find((entity) => entity.objectId === "place")!;
  const { resource: _resource, ...plain } = place;
  const fixture = {
    ...world,
    state: createWorldState({
      ...world.state,
      entities: world.state.entities.map((entity) =>
        entity.objectId === "place" ? plain : entity,
      ),
    }),
  };
  const started = executeWorldKernel(
    movementInput(
      { ...advanceInput(fixture, "moving-place", 0n), schedules: [] },
      "movement.start",
      startPayload(
        "place",
        { kind: "pose", pose: { ...place.pose, coordinates: [fixedPoint(4000n), fixedPoint(0n)] } },
        { unitsPerSecond: 1000n, observeUntil: 0n },
      ),
      "moving-place",
    ),
    { mode: "test" },
  );
  expect(started.ok ? undefined : started.error).toBeUndefined();
  if (!started.ok) return;
  const moving = { ...fixture, state: started.result.state };
  const selected = run(moving, 1024, 1n);
  for (const trace of selected.traces)
    expect(
      trace.candidates.filter((candidate) => candidate.action.targetObjectId === "place"),
    ).toEqual([]);
  const interrupted = executeWorldKernel(
    movementInput(
      advanceInput(
        {
          ...moving,
          state: selected.state,
          schedules: selected.schedules,
          template: { ...moving.template, randomState: selected.random },
        },
        "interrupt-place",
        500n,
      ),
      "movement.interrupt",
      { schemaVersion: 1, objectId: "place", at: 500n },
      "interrupt-place",
    ),
    { mode: "test" },
  );
  expect(interrupted.ok ? undefined : interrupted.error).toBeUndefined();
  if (interrupted.ok)
    expect(
      interrupted.result.events
        .filter((event) => event.type === "movement.interrupted")
        .map((event) => event.simulationTime),
    ).toEqual([500n]);
});
