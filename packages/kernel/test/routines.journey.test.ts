// test-tier: 0
// test-seconds: 0
// test-claim: Executes pack repertoire with exact named draws, preferred dens and continuation
//   replay

import { decodeSelectionAction } from "@clockgrove/contracts";
import {
  createWorldState,
  decodeWorldScenario,
  fixedPoint,
  personalitySchema,
  type WorldEntity,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import {
  canonicalSerialize,
  DEFAULT_BELIEF_POLICY,
  DEFAULT_RELATIONSHIP_POLICY,
  executeWorldKernel,
  foldWorldCognition,
  initializeNamedRandomStreams,
  learnedCognition,
  replayUtilityCounterfactual,
  reviseRelationship,
  type WorldKernelInput,
} from "../src/index.js";
import {
  DEFAULT_UTILITY,
  decisionsMaterial,
  food,
  shelter,
  utilitySample,
  utilityWorld,
  WITH,
} from "./decisions.scenario.js";
import { advanceInput, type EnvironmentWorld } from "./environment.scenario.js";
import {
  eventsOf,
  FOUNDERS_SPEC,
  lifecycleSample,
  lifeWorldFromSample,
} from "./lifecycle.scenario.js";
import { movementInput, startPayload } from "./spatial.scenario.js";
import { stateHash } from "./weather-needs.scenario.js";

const habits = {
  groom: ["here", "Grooming"],
  investigate: ["place", "Investigating"],
  "leave-den": ["outside", "Leaving the den"],
  play: ["here", "Playing"],
  relax: ["here", "Relaxing"],
  "return-den": ["shelter", "Returning to the den"],
} as const;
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
      entity.actor === undefined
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
  const configured = {
    ...policy,
    utility: {
      ...policy.utility!,
      repertoire: {
        schemaVersion: 1 as const,
        choiceStream: "routine-choice",
        timingStream: "routine-time",
        timingJitterMs: 127n,
        routines: Object.entries(habits).map(([name, [where, words]]) => ({
          where,
          words,
          kind: name,
          weight: name === kind ? 10000 : 1,
          durationMs: 3000n,
        })),
      },
    },
  };
  const fixture = withPolicy({ ...world, state }, configured);
  return {
    ...fixture,
    template: {
      ...fixture.template,
      retainUtilityInputs: true as const,
      randomState: initializeNamedRandomStreams({ version: 1, seed: "household-routines-v1" }, [
        "behavior",
        "routine-choice",
        "routine-time",
      ]),
    },
  };
}

function withPolicy(world: EnvironmentWorld, policy: WorldKernelInput["policies"]["policy"]) {
  const template = world.template;
  const pack = { ...template.pack, pack: { ...template.pack.pack, policy } };
  const policies = { ...template.policies, policy };
  return { ...world, template: { ...template, pack, policies } };
}
function withEntities(world: EnvironmentWorld, entities: readonly WorldEntity[]) {
  return { ...world, state: createWorldState({ ...world.state, entities }) };
}

function withMemory(world: EnvironmentWorld, target: WorldEntity, ref: string) {
  const memory = {
    ref,
    kind: "memory" as const,
    actorId: world.state.entities.find((entity) => entity.objectId === "left")!.objectId,
    targetObjectId: target.objectId,
    value: 0,
    effectiveAt: world.state.simulationTime,
  };
  const learnedCognition = {
    schemaVersion: 1 as const,
    source: "learned" as const,
    entries: [memory],
  };
  return { ...world, template: { ...world.template, learnedCognition } };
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
    if (value.complete) {
      const { state, schedules, updatedRandomState: random } = value;
      return { events, traces, captures, state, schedules, random };
    }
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

function locationChanges(events: ReturnType<typeof run>["events"]) {
  return events.flatMap((event) =>
    event.type === "location.changed" ? [[event.payload.objectId, event.payload.locationId]] : [],
  );
}
function applyMovement(world: EnvironmentWorld, input: ReturnType<typeof movementInput>) {
  const outcome = executeWorldKernel(input, { mode: "test" });
  if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
  const { state, schedules, updatedRandomState: randomState, events } = outcome.result;
  return { ...world, state, schedules, template: { ...world.template, randomState }, events };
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
  expect(eventsOf(first.events, "resource.consumed")).toEqual([]);
  for (const kind of Object.keys(habits)) {
    const variant = await household(kind);
    const result = run(variant, 1024, 6000n);
    const matching = result.traces.find((trace) => trace.selectedAction.kind === kind);
    expect(matching?.selectedAction.kind).toBe(kind);
    expect(
      decodeSelectionAction(
        {
          kind: matching!.selectedAction.kind,
          words: matching!.selectedAction.words,
          targetObjectId: matching!.selectedAction.targetObjectId ?? null,
        },
        "routine",
      ).kind,
    ).toBe(kind);
    if (kind === "return-den") expect(matching!.selectedAction.targetObjectId).toBe("den-b");
    if (kind === "leave-den") expect(locationChanges(result.events)).toContainEqual(["left", null]);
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

it("uses directed testimony trust for destinations after Personality and replays captured inputs", async () => {
  for (const kind of ["return-den", "investigate", "leave-den"] as const) {
    const original = await household(kind);
    const competitor = kind === "return-den" ? "den-a" : "place";
    for (const [trust, favourite, expected] of [
      [2000, false, competitor],
      [8000, false, "den-b"],
      [8000, true, competitor],
    ] as const) {
      const fixture = withEntities(
        original,
        original.state.entities.map((entity) => {
          if (entity.objectId === "den-b" && kind !== "return-den") {
            const { shelter: _shelter, ...place } = entity;
            return { ...place, resource: { kind: "food" as const, quantity: 100 } };
          }
          if (entity.objectId !== "left") return entity;
          const { locationId: _location, ...actor } = entity;
          return {
            ...actor,
            ...(kind === "return-den" ? {} : { locationId: entity.locationId }),
            personality: personalitySchema.parse({
              traits: [],
              preferences: favourite ? [competitor] : [],
              aversions: [],
              communicationStyle: "plain",
            }),
          };
        }),
      );
      const base = advanceInput(fixture, "tell-destination", 0n);
      if (base.input.kind !== "command") throw new Error("expected command");
      const told = executeWorldKernel(
        movementInput(
          {
            ...base,
            attribution: { ...base.attribution, effectiveActorId: "right" },
            input: {
              kind: "command",
              command: {
                ...base.input.command,
                attribution: { ...base.input.command.attribution, effectiveActorId: "right" },
              },
            },
          },
          "social.tell",
          {
            schemaVersion: 1,
            recipientId: "left",
            subjectId: "den-b",
            relation: kind === "return-den" ? "shelters" : "relieves-hunger",
          },
          "tell-destination",
        ),
        { mode: "test" },
      );
      if (!told.ok) throw new Error(JSON.stringify(told.error));
      const scope = { worldId: fixture.state.worldId, timelineId: fixture.state.timelineId };
      const policy = {
        ...DEFAULT_RELATIONSHIP_POLICY,
        evidence: {
          ...DEFAULT_RELATIONSHIP_POLICY.evidence,
          presence: { ...DEFAULT_RELATIONSHIP_POLICY.evidence.presence, trust },
        },
      };
      const edge = reviseRelationship(
        [],
        {
          kind: "presence",
          fromActorId: "left",
          toActorId: "right",
          simulationTime: 0,
          perceptionId: "prior-presence",
          sourceEventId: "prior-arrival",
          sources: [{ kind: "event", id: "prior-arrival", revision: 0 }],
        },
        "trust",
        policy,
        scope,
      )!;
      const folded = foldWorldCognition(
        fixture.state,
        told.result.events.map((kernelEvent) => ({
          kernelEvent,
          eventId: kernelEvent.eventId,
          commandId: "tell-destination",
        })),
        {
          policyVersion: "test.perception@1",
          actors: ["left", "right"],
          modality: "social",
          modalities: {},
          policy: {
            version: 3,
            modalities: [{ modality: "social", range: 3000 }],
            access: [],
            attention: [],
            occlusions: [],
            subscribers: [],
            viewers: [],
          },
        },
        { scope, policy: DEFAULT_BELIEF_POLICY, history: [] },
        {
          scope,
          policy,
          history: [
            {
              timelineId: scope.timelineId,
              payload: edge.payload as unknown as Parameters<
                typeof reviseRelationship
              >[0][number]["payload"],
            },
          ],
          decayUntil: 0,
          decayCommandId: "tell-destination",
        },
      );
      expect(folded.revisions.map(({ payload }) => payload.confidence)).toEqual([(trust * 3) / 4]);
      const learned = learnedCognition(
        "left",
        folded.revisions.map(({ payload }) => payload),
        [],
        DEFAULT_BELIEF_POLICY,
      );
      const memory = withMemory(
        fixture,
        fixture.state.entities.find((entity) => entity.objectId === competitor)!,
        "learned:episode:competitor",
      ).template.learnedCognition!.entries[0]!;
      const input = {
        ...fixture,
        template: {
          ...fixture.template,
          learnedCognition: {
            ...learned,
            entries: [
              ...learned.entries,
              { ...memory, ref: "learned:belief:competitor", kind: "belief" as const, value: 3750 },
              { ...memory, value: 10000 },
            ].sort((a, b) => (a.ref < b.ref ? -1 : 1)),
          },
        },
      };
      const result = run(input, 1024, 1000n);
      const trace = result.traces.find((decision) => decision.objectId === "left")!;
      expect(trace.selectedAction).toEqual({
        kind,
        habit: true,
        words: habits[kind][1],
        targetObjectId: expected,
      });
      expect(trace.randomDraws.map(({ stream }) => stream)).toEqual([
        "routine-choice",
        "routine-time",
      ]);
      expect(trace.beliefRefs).toEqual(
        [...learned.entries.map(({ ref }) => ref), "learned:belief:competitor"].sort(),
      );
      expect(trace.memoryRefs).toEqual(["learned:episode:competitor"]);
      const capture = result.captures.find((item) => item.actorId === "left")!;
      const replay = replayUtilityCounterfactual(capture, trace, [
        { kind: "need", need: "hunger", value: 0 },
      ]);
      expect(replay.status).toBe("compared");
      if (replay.status === "compared") {
        expect(replay.selection).toBe("unchanged");
        expect(replay.actual.trace.selectedAction).toEqual({
          kind,
          habit: true,
          words: habits[kind][1],
          targetObjectId: expected,
        });
      }
    }
  }
});

it("limits routine destinations to perceived or effective known places and records sight", async () => {
  for (const kind of ["investigate", "leave-den", "return-den"] as const) {
    const seeded = await household(kind);
    const initial = withEntities(
      seeded,
      seeded.state.entities.map((entity) => {
        if (entity.objectId !== "place") return entity;
        const { resource: _resource, ...place } = entity;
        return place;
      }),
    );
    const hiddenId = kind === "return-den" ? "den-b" : "place";
    const hidden = withEntities(
      initial,
      initial.state.entities.map((entity) =>
        entity.objectId === hiddenId
          ? {
              ...entity,
              pose: { ...entity.pose, coordinates: [fixedPoint(4000n), fixedPoint(0n)] },
            }
          : entity,
      ),
    );
    const unknown = run(hidden, 1024, 1n).traces[0]!;
    expect(
      unknown.candidates.filter(
        (candidate) =>
          candidate.action.kind === kind && candidate.action.targetObjectId === hiddenId,
      ),
    ).toEqual([]);
    const target = hidden.state.entities.find((entity) => entity.objectId === hiddenId)!;
    const known = withMemory(hidden, target, "learned:episode:place");
    const remembered = run(known, 1024, 1n).traces[0]!;
    expect(remembered.selectedAction).toEqual({
      kind,
      habit: true,
      words: habits[kind][1],
      targetObjectId: hiddenId,
    });
    expect(
      remembered.candidates.find((candidate) => candidate.action.kind === kind)?.features,
    ).toMatchObject({ perceived: 0n, remembered: 10000n, expectation: 0n });
    expect(remembered.memoryRefs).toEqual(["learned:episode:place"]);
    const visible = run(initial, 1024, 1n).traces[0]!;
    expect(visible.selectedAction).toEqual({
      kind,
      habit: true,
      words: habits[kind][1],
      targetObjectId: hiddenId,
    });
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
    const configuredWorld = withPolicy(world, configured);
    const fixture = {
      ...configuredWorld,
      template: {
        ...configuredWorld.template,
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
    const fixture = withEntities(
      world,
      world.state.entities.map((entity) =>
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
    );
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
      expect(locationChanges(result.events)).toContainEqual(["left", null]);
  }
});

it("retains memory evidence for unchosen alternatives that change the destination pool", async () => {
  const world = await household("investigate");
  const place = world.state.entities.find((entity) => entity.objectId === "place")!;
  const water = {
    ...place,
    objectId: "a-water" as typeof place.objectId,
    pose: { ...place.pose, coordinates: [fixedPoint(4000n), fixedPoint(0n)] as const },
    resource: { kind: "water" as const, quantity: 0 },
  };
  const fixture = withEntities(world, [
    ...world.state.entities,
    { ...place, objectId: "place-b" as typeof place.objectId },
    water,
  ]);
  const unknown = run(fixture, 1024, 1n).traces[0]!;
  const known = withMemory(fixture, water, "learned:episode:empty-water");
  const remembered = run(known, 1024, 1n).traces[0]!;
  expect(unknown.selectedAction).toEqual({
    kind: "investigate",
    words: "Investigating",
    habit: true,
    targetObjectId: "place",
  });
  expect(remembered.selectedAction).toEqual({
    kind: "investigate",
    words: "Investigating",
    habit: true,
    targetObjectId: "place-b",
  });
  expect(remembered.randomDraws).toEqual(unknown.randomDraws);
  expect(remembered.memoryRefs).toEqual(["learned:episode:empty-water"]);
});

it("excludes moving destinations so their movement can be interrupted", async () => {
  const world = await household("investigate");
  const place = world.state.entities.find((entity) => entity.objectId === "place")!;
  const { resource: _resource, ...plain } = place;
  const fixture = {
    ...withEntities(
      world,
      world.state.entities.map((entity) => (entity.objectId === "place" ? plain : entity)),
    ),
    schedules: world.schedules.map((item) => ({ ...item, dueAt: 1n as typeof item.dueAt })),
  };
  const destination = {
    kind: "pose",
    pose: { ...place.pose, coordinates: [fixedPoint(4000n), fixedPoint(0n)] },
  };
  const moving = applyMovement(
    fixture,
    movementInput(
      advanceInput(fixture, "moving-place", 0n),
      "movement.start",
      startPayload("place", destination, { unitsPerSecond: 1000n, observeUntil: 0n }),
      "moving-place",
    ),
  );
  const selected = run(moving, 1024, 1n);
  expect(selected.traces).toHaveLength(2);
  for (const trace of selected.traces)
    expect(
      trace.candidates.filter((candidate) => candidate.action.targetObjectId === "place"),
    ).toEqual([]);
  const settled = {
    ...moving,
    state: selected.state,
    schedules: selected.schedules,
    template: { ...moving.template, randomState: selected.random },
  };
  const interrupted = applyMovement(
    settled,
    movementInput(
      advanceInput(settled, "interrupt-place", 500n),
      "movement.interrupt",
      { schemaVersion: 1, objectId: "place", at: 500n },
      "interrupt-place",
    ),
  );
  expect(
    eventsOf(interrupted.events, "movement.interrupted").map((event) => event.simulationTime),
  ).toEqual([500n]);
});

async function familyWorld(distance = 3000n, rain = 0) {
  const world = await household("play");
  const life = await lifeWorldFromSample(
    lifecycleSample({
      ...FOUNDERS_SPEC,
      actors: [
        ["left", null],
        ["right", null],
      ],
      founderBornAt: { right: -20001 },
      lifecycle: {
        ...FOUNDERS_SPEC.lifecycle,
        stages: [
          ["newborn", 0],
          ["adult", 20000],
        ],
        lifespanMs: 100000,
        deathHealth: 0,
        conceptionChance: 0,
        conceptionIntervalMs: 50000,
      },
    }),
  );
  const refuge = world.state.entities.find((entity) => entity.objectId === "den-b")!;
  const policy = world.template.policies.policy;
  const configured = withPolicy(world, {
    ...policy,
    lifecycle: life.template.policies.policy.lifecycle!,
    utility: {
      ...policy.utility!,
      familySafety: [
        {
          kind: "return-den",
          words: "Returning to the den",
          dependentStages: ["newborn"],
          maxParentDistance: 1000n,
          refugeObjectId: refuge.objectId,
          rainIntensityAtLeast: 5000,
        },
      ],
    },
  });
  const state = createWorldState({
    ...world.state,
    weather: { ...world.state.weather, rainIntensity: rain },
    lifecycle: {
      ...life.state.lifecycle!,
      entries: life.state.lifecycle!.entries.map((entry) =>
        entry.objectId === "left"
          ? { ...entry, parentIds: [life.state.lifecycle!.entries[1]!.objectId], generation: 1 }
          : entry,
      ),
    },
    entities: world.state.entities.map((entity) => {
      if (entity.actor === undefined) return entity;
      const { locationId: _location, ...unlocated } = entity;
      return {
        ...unlocated,
        lifecycle: { status: "active" as const },
        ...(entity.objectId === "right"
          ? { pose: { ...entity.pose, coordinates: [fixedPoint(distance), fixedPoint(0n)] } }
          : {}),
      };
    }),
  });
  return {
    ...configured,
    state,
    template: {
      ...configured.template,
      randomState: initializeNamedRandomStreams({ version: 1, seed: "household-routines-v1" }, [
        "behavior",
        "lifecycle",
        "routine-choice",
        "routine-time",
      ]),
    },
  };
}

it("reunites canonical dependents and parents at one refuge with exact replay and continuation", async () => {
  const world = await familyWorld();
  const first = run(world, 1024, 6000n);
  expect(first.traces.slice(0, 2).map((trace) => [trace.objectId, trace.selectedAction])).toEqual([
    [
      "left",
      { kind: "return-den", words: "Returning to the den", habit: true, targetObjectId: "den-b" },
    ],
    [
      "right",
      { kind: "return-den", words: "Returning to the den", habit: true, targetObjectId: "den-b" },
    ],
  ]);
  expect(locationChanges(first.events)).toContainEqual(["left", "den-b"]);
  expect(locationChanges(first.events)).toContainEqual(["right", "den-b"]);
  expect(first.traces[0]!.randomDraws.map((draw) => draw.stream)).toEqual([
    "routine-choice",
    "routine-time",
  ]);
  expect(first.traces[2]!.simulationTime).toBe(1060n);
  expect(
    first.traces[0]!.candidates.filter(
      (candidate) =>
        candidate.action.kind === "return-den" && candidate.action.targetObjectId === "den-b",
    ),
  ).toHaveLength(1);
  expect(canonicalSerialize(run(world, 1024, 6000n))).toBe(canonicalSerialize(first));
  const split = run(world, 1, 6000n);
  expect(canonicalSerialize(decisionsMaterial(split.events))).toBe(
    canonicalSerialize(decisionsMaterial(first.events)),
  );
  expect(canonicalSerialize(split.schedules)).toBe(canonicalSerialize(first.schedules));
  expect(canonicalSerialize(split.random)).toBe(canonicalSerialize(first.random));
  expect(
    replayUtilityCounterfactual(first.captures[0]!, first.traces[0]!, [
      { kind: "need", need: "hunger", value: 10000 },
    ]),
  ).toMatchObject({ status: "compared" });
  const broadRefuge = withEntities(
    world,
    world.state.entities.map((entity) =>
      entity.objectId === "den-b"
        ? { ...entity, shelter: { ...entity.shelter!, coverRadius: 4000n } }
        : entity,
    ),
  );
  expect(
    run(broadRefuge, 1024, 1000n)
      .state.entities.filter((entity) => entity.actor !== undefined)
      .map((entity) => [entity.objectId, entity.pose.coordinates]),
  ).toEqual([
    ["left", [2000n, 0n]],
    ["right", [2000n, 0n]],
  ]);
  const slow = withPolicy(broadRefuge, {
    ...world.template.policies.policy,
    utility: { ...world.template.policies.policy.utility!, unitsPerSecond: 1200n },
  });
  const slowArrival = run(slow, 1024, 2000n);
  expect(
    slowArrival.traces.find((trace) => trace.objectId === "left" && trace.simulationTime === 1060n)!
      .selectedAction,
  ).toEqual({
    kind: "return-den",
    words: "Returning to the den",
    habit: true,
    targetObjectId: "den-b",
  });
  expect(
    slowArrival.state.entities
      .filter((entity) => entity.actor !== undefined)
      .map((entity) => [entity.objectId, entity.pose.coordinates]),
  ).toEqual([
    ["left", [2000n, 0n]],
    ["right", [2000n, 0n]],
  ]);
  const diagonal = await familyWorld(1000n);
  expect(
    run(
      withEntities(
        diagonal,
        diagonal.state.entities.map((entity) =>
          entity.objectId === "right"
            ? {
                ...entity,
                pose: { ...entity.pose, coordinates: [fixedPoint(1000n), fixedPoint(1n)] },
              }
            : entity,
        ),
      ),
      1024,
      0n,
    ).traces.map((trace) => trace.selectedAction.kind),
  ).toEqual(["return-den", "return-den"]);
  for (const distance of [999n, 1000n]) {
    const boundary = run(await familyWorld(distance), 1024, 0n);
    expect(boundary.traces.map((trace) => trace.selectedAction.kind)).toEqual(["play", "play"]);
  }
});

it("sends exposed dependents and living parents to refuge during authored rain and holds covered family", async () => {
  const unlocated = await familyWorld(0n, 10000);
  expect(run(unlocated, 1024, 0n).traces.map((trace) => trace.selectedAction.kind)).toEqual([
    "return-den",
    "return-den",
  ]);
  const overlap = withEntities(
    unlocated,
    unlocated.state.entities.map((entity) =>
      entity.objectId === "den-a"
        ? { ...entity, shelter: { ...entity.shelter!, coverRadius: 4000n, rainProtection: 0 } }
        : entity,
    ),
  );
  const sheltered = run(overlap, 1024, 3000n);
  expect(
    sheltered.state.entities
      .filter((entity) => entity.actor !== undefined)
      .map((entity) => [
        entity.objectId,
        entity.locationId,
        entity.actor!.meters.find((m) => m.name === "wetness")!.value,
      ]),
  ).toEqual([
    ["left", "den-b", 0],
    ["right", "den-b", 0],
  ]);
  const world = await familyWorld(0n, 5000);
  // den-a covers the initial origin; removing its protection exposes the child there.
  const exposed = withEntities(
    world,
    world.state.entities.map((entity) =>
      entity.objectId === "den-a"
        ? { ...entity, shelter: { ...entity.shelter!, rainProtection: 0 } }
        : entity,
    ),
  );
  expect(run(exposed, 1024, 0n).traces.map((trace) => trace.selectedAction)).toEqual([
    { kind: "return-den", words: "Returning to the den", habit: true, targetObjectId: "den-b" },
    { kind: "return-den", words: "Returning to the den", habit: true, targetObjectId: "den-b" },
  ]);
  const protectedChild = withEntities(
    exposed,
    exposed.state.entities.map((entity) =>
      entity.objectId === "left" ? { ...entity, weatherProtection: { rainProtection: 1 } } : entity,
    ),
  );
  expect(
    run(protectedChild, 1024, 0n).traces.map((trace) => trace.selectedAction.kind),
  ).not.toContain("return-den");
  const orphan = {
    ...exposed,
    state: createWorldState({
      ...exposed.state,
      entities: exposed.state.entities.map((entity) =>
        entity.objectId === "right" ? { ...entity, lifecycle: { status: "dead" } } : entity,
      ),
      lifecycle: {
        ...exposed.state.lifecycle!,
        entries: exposed.state.lifecycle!.entries.map((entry) =>
          entry.objectId === "right"
            ? { ...entry, death: { diedAt: exposed.state.simulationTime, cause: "health" } }
            : entry,
        ),
      },
    }),
    schedules: exposed.schedules.filter((item) => item.payload.objectId !== "right"),
  };
  expect(run(orphan, 1024, 0n).traces.map((trace) => trace.selectedAction)).toEqual([
    { kind: "return-den", words: "Returning to the den", habit: true, targetObjectId: "den-b" },
  ]);
  const covered = withEntities(
    await familyWorld(),
    world.state.entities.map((entity) =>
      entity.objectId === "left"
        ? { ...entity, pose: { ...entity.pose, coordinates: [fixedPoint(2000n), fixedPoint(0n)] } }
        : entity.objectId === "right"
          ? {
              ...entity,
              pose: { ...entity.pose, coordinates: [fixedPoint(4000n), fixedPoint(0n)] },
            }
          : entity,
    ),
  );
  expect(run(covered, 1024, 0n).traces[0]!.selectedAction).toEqual({ kind: "rest" });
  const below = {
    ...exposed,
    state: createWorldState({
      ...exposed.state,
      weather: { ...exposed.state.weather, rainIntensity: 4999 },
    }),
  };
  expect(run(below, 1024, 0n).traces.map((trace) => trace.selectedAction.kind)).not.toContain(
    "return-den",
  );
});

it("retains valid routines for unavailable refuges and ignores unrelated, dead or grown family", async () => {
  const world = await familyWorld();
  const unprotected = withEntities(
    world,
    world.state.entities.map((entity) =>
      entity.objectId === "den-b"
        ? { ...entity, shelter: { ...entity.shelter!, coverRadius: 4000n, rainProtection: 0 } }
        : entity.objectId === "left"
          ? { ...entity, locationId: "den-b" as typeof entity.objectId }
          : entity,
    ),
  );
  const fallback = run(unprotected, 1024, 0n);
  expect(fallback.traces.map((trace) => trace.selectedAction.kind)).toEqual(["play", "play"]);
  expect(
    fallback.traces
      .find((trace) => trace.objectId === "left")!
      .candidates.filter(
        (candidate) =>
          candidate.action.kind === "return-den" && candidate.action.targetObjectId === "den-b",
      ),
  ).toEqual([]);
  const movingFixture = {
    ...world,
    schedules: world.schedules.map((item) => ({ ...item, dueAt: 1n as typeof item.dueAt })),
  };
  const refuge = world.state.entities.find((entity) => entity.objectId === "den-b")!;
  const moving = applyMovement(
    movingFixture,
    movementInput(
      advanceInput(movingFixture, "moving-refuge", 0n),
      "movement.start",
      startPayload(
        "den-b",
        {
          kind: "pose",
          pose: { ...refuge.pose, coordinates: [fixedPoint(3000n), fixedPoint(0n)] },
        },
        { unitsPerSecond: 1000n, observeUntil: 0n },
      ),
      "moving-refuge",
    ),
  );
  expect(run(moving, 1024, 1n).traces.map((trace) => trace.selectedAction.kind)).toEqual([
    "play",
    "play",
  ]);
  for (const variant of [
    "retired",
    "dead-refuge",
    "unprotected",
    "unreachable",
    "unrelated",
    "grown",
    "dead",
  ] as const) {
    let state = world.state;
    if (variant === "retired" || variant === "dead-refuge" || variant === "unprotected")
      state = withEntities(
        world,
        state.entities.map((entity) =>
          entity.objectId !== "den-b"
            ? entity
            : variant === "retired" || variant === "dead-refuge"
              ? { ...entity, lifecycle: { status: variant === "retired" ? "retired" : "dead" } }
              : { ...entity, shelter: { ...entity.shelter!, rainProtection: 0 } },
        ),
      ).state;
    if (variant === "unreachable")
      state = createWorldState({
        ...state,
        anchorGraphs: state.anchorGraphs!.map((graph) => ({ ...graph, edges: [] })),
      });
    if (variant === "unrelated" || variant === "grown" || variant === "dead")
      state = createWorldState({
        ...state,
        ...(variant === "dead"
          ? {
              entities: state.entities.map((entity) =>
                entity.objectId === "right" ? { ...entity, lifecycle: { status: "dead" } } : entity,
              ),
            }
          : {}),
        lifecycle: {
          ...state.lifecycle!,
          entries: state.lifecycle!.entries.map((entry) =>
            variant === "dead" && entry.objectId === "right"
              ? { ...entry, death: { diedAt: state.simulationTime, cause: "health" } }
              : entry.objectId !== "left"
                ? entry
                : variant === "unrelated"
                  ? { ...entry, parentIds: [], generation: 0 }
                  : variant === "grown"
                    ? { ...entry, bornAt: -20000n, stageIndex: 1 }
                    : entry,
          ),
        },
      });
    const result = run(
      {
        ...world,
        state,
        schedules:
          variant === "dead"
            ? world.schedules.filter((item) => item.payload.objectId !== "right")
            : world.schedules,
      },
      1024,
      0n,
    );
    expect(
      result.traces.map((trace) => trace.selectedAction.kind),
      variant,
    ).toEqual(variant === "dead" ? ["play"] : ["play", "play"]);
  }
});

it("scales a shelters belief by need so a hungry actor seeks food when dry and shelter in rain", async () => {
  const learned = learnedCognition(
    "left",
    [
      {
        beliefId: "belief:den",
        provenance: {
          ownerActorId: "left",
          sources: [{ kind: "event", id: "arrival", revision: 0 }],
          acquisition: "direct-perception",
          epistemic: "direct",
          policyVersion: DEFAULT_BELIEF_POLICY.policyVersion,
          modelVersion: "none",
        },
        proposition: { subject: "den", relation: "shelters", object: "left" },
        confidence: 9001,
        status: "active",
        revision: 1,
        previousRevisionId: null,
        episodeId: "episode:arrival",
        evidence: "supports",
        simulationTime: 0,
      },
    ],
    [],
    DEFAULT_BELIEF_POLICY,
  );
  for (const [scale, rain, score, choice] of [
    [undefined, 0, 3609401n, "den"],
    [false, 0, 3609401n, "den"],
    [true, 0, 0n, "meal"],
    [true, 3333, 2036263n, "meal"],
    [true, 10000, 6109401n, "den"],
  ] as const) {
    const spec = WITH({
      actors: [["left", null]],
      items: [food("meal", [1000, 0]), shelter("den", [0, 1000], 1000)],
      segments: [[10000, rain, "weather"]],
      hunger: 3000,
      hungerPerInterval: 0,
      wetnessPerInterval: 0,
      utility: { ...DEFAULT_UTILITY, expectationWeight: 401, travelWeight: 0 },
    });
    const sample = utilitySample(spec);
    if (scale !== undefined) sample.pack.policy.utility.scaleExpectationByNeed = scale;
    const { pack } = decodeWorldScenario(sample, await stateHash(sample));
    const world = withPolicy(await utilityWorld(spec), pack.policy);
    const [trace] = run(
      { ...world, template: { ...world.template, learnedCognition: learned } },
      1024,
      1000n,
    ).traces;
    expect(trace!.selectedAction.targetObjectId).toBe(choice);
    expect(
      trace!.candidates.find((candidate) => candidate.action.kind === "seek-shelter"),
    ).toMatchObject({
      features: { expectation: 9001n },
      score,
    });
  }
});

it("chooses one named pastime at a fixed place and evacuates only the group whose alarm sounds without a repertoire", async () => {
  const world = await household();
  const policy = world.template.policies.policy;
  const { repertoire, ...utility } = policy.utility!;
  const id = (name: string) =>
    world.state.entities.find((item) => item.objectId === name)!.objectId;
  const station = withPolicy(world, {
    ...policy,
    utility: {
      ...utility,
      repertoire: {
        ...repertoire!,
        timingJitterMs: 0n,
        routines: [
          {
            kind: "calibrate",
            words: "Calibrating gauges",
            where: { objectId: id("place") },
            weight: 1,
            durationMs: 2500n,
          },
        ],
      },
    },
  });
  const idle = run(station, 1024, 2500n);
  expect(idle.traces[0]!.selectedAction).toEqual({
    habit: true,
    kind: "calibrate",
    words: "Calibrating gauges",
    targetObjectId: "place",
  });
  expect(idle.traces[2]!.simulationTime).toEqual(2500n);
  const evacuation = (quantity: number) =>
    withPolicy(world, {
      ...policy,
      utility: {
        ...utility,
        familySafety: [
          {
            kind: "launch",
            words: "Boarding the shuttle",
            members: [id("left")],
            refugeObjectId: id("place"),
            when: {
              source: { objectId: "place" },
              path: ["resource", "quantity"],
              op: "eq",
              value: quantity,
            },
          },
          {
            kind: "shield",
            words: "Taking cover",
            members: [id("right")],
            refugeObjectId: id("den-b"),
            when: { source: "actor", path: ["objectId"], op: "eq", value: "right" },
          },
        ],
      },
    });
  expect(run(evacuation(100), 1024, 0n).traces.map((trace) => trace.selectedAction)).toEqual([
    { habit: true, kind: "launch", words: "Boarding the shuttle", targetObjectId: "place" },
    { habit: true, kind: "shield", words: "Taking cover", targetObjectId: "den-b" },
  ]);
  expect(run(evacuation(99), 1024, 0n).traces.map((trace) => trace.selectedAction.kind)).toEqual([
    "seek-food",
    "shield",
  ]);
});

it("relieves a comfortable resident through weighted rest and scores rest separately when omitted", async () => {
  const base = await household();
  const tired = withEntities(
    base,
    base.state.entities.map((entity) =>
      !entity.actor
        ? entity
        : {
            ...entity,
            actor: {
              ...entity.actor,
              meters: [
                {
                  ...entity.actor.meters[0]!,
                  value: 300,
                  relief: "rest" as const,
                  reliefPerUnit: 100,
                },
              ],
            },
          },
    ),
  );
  const policy = tired.template.policies.policy;
  const utility = policy.utility!;
  const decide = (kind: string) =>
    run(
      withPolicy(tired, {
        ...policy,
        utility: {
          ...utility,
          repertoire: {
            ...utility.repertoire!,
            routines: [
              { kind, words: "Taking a break", where: "here", durationMs: 3000n, weight: 1 },
            ],
          },
        },
      }),
      1024,
      0n,
    );
  const rested = decide("rest");
  expect(rested.traces[0]!.selectedAction).toEqual({
    kind: "rest",
    words: "Taking a break",
    habit: true,
  });
  expect(rested.state.entities.find((e) => e.objectId === "left")!.actor!.meters[0]!.value).toBe(
    200,
  );
  expect(
    decide("relax").traces[0]!.candidates.find((c) => c.action.kind === "rest")?.features.taskNeed,
  ).toBe(300n);
});
