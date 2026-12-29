// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 0.3
// test-claim: Re-decides at the instant the food its actor walks toward is eaten, not a decision
//   interval later
import {
  decodeWorldScenario,
  type LearnedCognition,
  type LearnedEntry,
  replayWorldEvents,
  validateUtilityPolicy,
  validateWorldBehaviorPack,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import type { PlanningRequest } from "../src/systems/utility/ambiguity.js";
import { executeWorldKernel } from "../src/world.js";
import {
  DEFAULT_UTILITY,
  decisionsMaterial,
  food,
  SNACK_SPEC,
  utilitySample,
  utilityWorld,
  WITH,
} from "./decisions.scenario.js";
import { baseSpec, ecologySample } from "./ecology.scenario.js";
import {
  advanceInput,
  applyCommand,
  commandInput,
  environmentWorld,
  GOLDEN_SPEC,
  runChain,
  runLive,
} from "./environment.scenario.js";
import { applyLifecycle, BASE_LIFECYCLE, lifecycleRandom } from "./lifecycle.scenario.js";
import { scenarioInput } from "./weather-needs.scenario.js";

it("re-decides at the instant the food its actor walks toward is eaten, not a decision interval later", async () => {
  const world = await utilityWorld(
    WITH({
      intervalMs: 10000,
      actors: [
        ["a-weather", null],
        ["b-weather", null],
      ],
      starts: [
        [0, 0],
        [1000, 0],
      ],
      items: [food("bin", [2000, 0], 1)],
    }),
  );
  const run = runChain(world, "redecide", 3000n);
  const journal = run.events
    .filter((event) =>
      [
        "routine.selected",
        "resource.consumed",
        "movement.completed",
        "movement.interrupted",
      ].includes(event.type),
    )
    .map((event) => [
      event.simulationTime,
      event.type,
      (event.payload as { objectId: string }).objectId,
      (event.payload as { action?: { kind: string } }).action?.kind,
    ]);
  expect(journal).toEqual([
    [0n, "routine.selected", "a-weather", "seek-food"],
    [0n, "routine.selected", "b-weather", "seek-food"],
    [500n, "movement.completed", "b-weather", undefined],
    [500n, "resource.consumed", "bin", undefined],
    [500n, "routine.selected", "a-weather", "stay"],
    [500n, "movement.interrupted", "a-weather", undefined],
  ]);
});

it("re-decides at the instant a crop its actor walks toward spoils, not at arrival", async () => {
  // The bin is a plant whose second stage spoils at 1000 ms, before the walker arrives at 1450 ms.
  const spec = WITH({
    intervalMs: 10000,
    actors: [["a-weather", null]],
    starts: [[0, 0]],
    items: [food("bin", [2900, 0], 3)],
  });
  const base = await utilityWorld(spec);
  const sample = utilitySample(spec);
  const plant = ecologySample(
    baseSpec({
      plants: [
        {
          objectId: "bin",
          bands: ["all"],
          stages: [
            ["ripe", 0],
            ["spoiled", 1000],
          ],
          protection: null,
          initialWetness: 10000,
        },
      ],
    }),
  );
  const ecology = plant.pack.policy.ecology as { plants: { stages: Record<string, unknown>[] }[] };
  ecology.plants[0]!.stages[1]!.spoils = true;
  sample.pack.policy.ecology = ecology as never;
  sample.initialState.ecology = plant.initialState.ecology;
  const decoded = decodeWorldScenario(sample, base.template.pack.pack.contentHash);
  const state = { ...base.state, ecology: decoded.initialState.ecology! };
  const template = await scenarioInput(undefined, 0, 32, {}, 32, {
    pack: decoded.pack,
    initialState: state,
  });
  const run = runChain({ ...base, state, template }, "spoiling-crop", 3000n);
  const journal = run.events
    .filter((event) =>
      [
        "routine.selected",
        "growth.stage-changed",
        "movement.completed",
        "movement.interrupted",
      ].includes(event.type),
    )
    .map((event) => [
      event.simulationTime,
      event.type,
      (event.payload as { objectId: string }).objectId,
      (event.payload as { action?: { kind: string } }).action?.kind,
    ]);
  expect(journal).toEqual([
    [0n, "routine.selected", "a-weather", "seek-food"],
    [1000n, "growth.stage-changed", "bin", undefined],
    [1000n, "routine.selected", "a-weather", "stay"],
    [1000n, "movement.interrupted", "a-weather", undefined],
  ]);
});

it("re-decides at the instant a crop spoils even when another actor dies at that instant", async () => {
  // b-weather reaches its 100000 ms lifespan at 1000 ms, the instant the bin spoils.
  const spec = WITH({
    intervalMs: 10000,
    actors: [
      ["a-weather", null],
      ["b-weather", null],
    ],
    starts: [
      [0, 0],
      [0, 9000],
    ],
    items: [food("bin", [2900, 0], 3)],
  });
  const base = await utilityWorld(spec);
  const sample = applyLifecycle(
    utilitySample(spec),
    {
      lifecycle: {
        ...BASE_LIFECYCLE,
        stages: [
          ["adult", 0],
          ["elder", 50000],
        ],
        lifespanMs: 100000,
        deathHealth: 0,
        conceptionChance: 0,
        successorRule: null,
      },
      founderBornAt: { "b-weather": -99000 },
    },
    ["a-weather", "b-weather"],
  );
  const plant = ecologySample(
    baseSpec({
      plants: [
        {
          objectId: "bin",
          bands: ["all"],
          stages: [
            ["ripe", 0],
            ["spoiled", 1000],
          ],
          protection: null,
          initialWetness: 10000,
        },
      ],
    }),
  );
  const ecology = plant.pack.policy.ecology as { plants: { stages: Record<string, unknown>[] }[] };
  ecology.plants[0]!.stages[1]!.spoils = true;
  sample.pack.policy.ecology = ecology as never;
  sample.initialState.ecology = plant.initialState.ecology;
  const decoded = decodeWorldScenario(sample, base.template.pack.pack.contentHash);
  const state = {
    ...base.state,
    ecology: decoded.initialState.ecology!,
    lifecycle: decoded.initialState.lifecycle!,
    entities: base.state.entities.map((entity) =>
      entity.needs === undefined ? entity : { ...entity, lifecycle: { status: "active" as const } },
    ),
  };
  const template = await scenarioInput(undefined, 0, 32, lifecycleRandom(), 32, {
    pack: decoded.pack,
    initialState: state,
  });
  const run = runChain({ ...base, state, template }, "spoiling-crop-death", 3000n);
  const journal = run.events
    .filter((event) =>
      [
        "routine.selected",
        "growth.stage-changed",
        "lifecycle.died",
        "movement.completed",
        "movement.interrupted",
      ].includes(event.type),
    )
    .map((event) => [
      event.simulationTime,
      event.type,
      (event.payload as { objectId: string }).objectId,
      (event.payload as { action?: { kind: string } }).action?.kind,
    ]);
  expect(journal).toEqual([
    [0n, "routine.selected", "a-weather", "seek-food"],
    [0n, "routine.selected", "b-weather", "stay"],
    [1000n, "growth.stage-changed", "bin", undefined],
    [1000n, "lifecycle.died", "b-weather", undefined],
    [1000n, "routine.selected", "a-weather", "stay"],
    [1000n, "movement.interrupted", "a-weather", undefined],
  ]);
});

it("keeps advancing a rule-based policy once a shelter an actor selected is retired", async () => {
  const before = runChain(await environmentWorld(GOLDEN_SPEC), "to-9500", 9500n).world;
  const retire = commandInput(before, "object.retire" as "world.advance", "retire-shelter", {
    objectId: "shelter-10000",
    disposition: "discard",
  });
  const retired = applyCommand(before, retire);
  expect(retired.events.map((event) => event.type)).toContain("object.retired");
  const run = runChain(retired.world, "after-retire", 12000n);
  expect(run.world.state.simulationTime).toBe(12000n);
  const sheltered = run.events
    .filter((event) => event.type === "routine.selected")
    .map((event) => (event.payload as { action: { targetObjectId?: string } }).action)
    .filter((action) => action.targetObjectId === "shelter-10000");
  expect(sheltered).toEqual([]);
});

// Issue 523: the declaration escalates on real novelty (no evidence at all) and on close calls in
// basis points of the best score.
const requestsOf = (run: ReturnType<typeof runChain>, at?: bigint) =>
  run.calls.flatMap((call) =>
    call.outcome.ok
      ? call.outcome.result.decisionDrafts
          .filter((draft) => draft.kind === "planning-request")
          .map((draft) => draft.decision as unknown as PlanningRequest)
          .filter((request) => at === undefined || request.simulationTime === at)
          .map((request) => [request.ambiguityVersion, request.condition])
      : [],
  );

it("raises a novelty request only for a target the actor holds no evidence about", async () => {
  const NOVELTY = [{ kind: "unperceived-target" }];
  const den = async (kind: "memory" | "belief" | "learned" | "none") => {
    const world = await utilityWorld({
      ...SNACK_SPEC,
      // Hungry enough that the den outscores staying on need alone, with nothing believed of it.
      hunger: 9000,
      ambiguity: { schemaVersion: 2, conditions: NOVELTY },
      // Beyond the 3000 perception range: only cognition makes the den a candidate.
      items: [food("den", [8000, 0], 6)],
      scripted:
        kind === "learned"
          ? []
          : [
              {
                ref: `scripted:${kind === "none" ? "belief" : kind}:den`,
                kind: kind === "none" ? "belief" : kind,
                actorId: "resident-x",
                targetObjectId: "den",
                // "none": an entry of no value, so nothing is believed (expectation 0).
                value: kind === "none" ? 0 : 6000,
                effectiveAt: 0n,
              },
            ],
    });
    const learned: LearnedCognition = {
      schemaVersion: 1,
      source: "learned",
      entries: [
        {
          ref: "learned:belief:den@1",
          kind: "belief",
          actorId: "resident-x",
          targetObjectId: "den",
          value: 6000,
          effectiveAt: 0n,
        } as LearnedEntry,
      ],
    };
    const template =
      kind === "learned" ? { ...world.template, learnedCognition: learned } : world.template;
    return requestsOf(runChain({ ...world, template }, kind, 500n));
  };
  const novel = { kind: "unperceived-target", targetObjectId: "den" };
  expect(await den("memory")).toEqual([]);
  expect(await den("learned")).toEqual([]);
  expect(await den("belief")).toEqual([]);
  expect(await den("none")).toEqual([[2, novel]]);
});

it("refuses an ambiguity declaration of version 1 at its schemaVersion", async () => {
  const { utility, wellbeing } = (await utilityWorld(SNACK_SPEC)).template.pack.pack.policy;
  const v1 = { schemaVersion: 1, conditions: [{ kind: "score-margin", maxMargin: 50000n }] };
  let refused: unknown;
  try {
    validateUtilityPolicy({ ...utility, ambiguity: v1 }, wellbeing);
  } catch (error) {
    refused = error;
  }
  expect(refused).toMatchObject({
    name: "UtilityValidationError",
    path: "policy.utility.ambiguity.schemaVersion",
    message: "policy.utility.ambiguity.schemaVersion: unsupported ambiguity schema version",
  });
});

it("judges a close call in basis points of the best score, whatever the actor's hunger", async () => {
  // Two holders at one spot, out of view until remembered at 1000, differing only in freshness
  // there: both arrived at 0, fresh with a 10000 ms shelf life (9000 bp), stale with 5000 (8000 bp).
  // With no hunger growth, travel or expectation weight, each score is hunger x 1000 x freshness, so
  // the gap is 1/9 of the best score (1111.1 bp) at any hunger.
  const verdicts = async (ambiguity: unknown, hunger: number, staleShelf = 5000) => {
    const memory = (target: string) => ({
      ref: `scripted:memory:${target}`,
      kind: "memory" as const,
      actorId: "t-weather",
      targetObjectId: target,
      value: 0,
      effectiveAt: 1000n,
    });
    const world = await utilityWorld(
      WITH({
        hunger,
        hungerPerInterval: 0,
        ambiguity,
        items: [food("fresh", [8000, 0]), food("stale", [8000, 0])],
        perishables: [
          ["fresh", 10000, 0],
          ["stale", staleShelf, 0],
        ],
        scripted: [memory("fresh"), memory("stale")],
        utility: { ...DEFAULT_UTILITY, travelWeight: 0, expectationWeight: 0 },
      }),
    );
    return requestsOf(runChain(world, `hunger-${hunger}`, 1500n), 1000n);
  };
  const v2 = (maxMarginBp: number) => ({
    schemaVersion: 2,
    conditions: [{ kind: "score-margin", maxMarginBp }],
  });
  for (const hunger of [500, 9000]) {
    expect(await verdicts(v2(1112), hunger)).toEqual([
      [2, { kind: "score-margin", maxMarginBp: 1112, margin: BigInt(hunger * 100) }],
    ]);
    expect(await verdicts(v2(1111), hunger)).toEqual([]);
  }
  // An exact tie still holds at 0 basis points.
  expect(await verdicts(v2(0), 9000, 10000)).toEqual([
    [2, { kind: "score-margin", maxMarginBp: 0, margin: 0n }],
  ]);
});

it("refuses routine array accessors without invoking them and requires enumerable own entries", async () => {
  const { utility, wellbeing } = (await utilityWorld(SNACK_SPEC)).template.pack.pack.policy;
  const routines = ["groom", "investigate", "leave-den", "play", "rest", "return-den"].map(
    (kind) => ({ kind, weight: 1000, durationMs: 60000n }),
  );
  const repertoire = {
    schemaVersion: 1,
    choiceStream: "routines.choice",
    timingStream: "routines.timing",
    timingJitterMs: 30000n,
    routines,
  };
  let reads = 0;
  for (const descriptor of [
    { enumerable: true, get: () => (++reads === 1 ? routines[0] : null) },
    { enumerable: false, value: routines[0] },
  ]) {
    const entries = [...routines];
    Object.defineProperty(entries, "0", descriptor);
    expect(() =>
      validateUtilityPolicy(
        { ...utility, repertoire: { ...repertoire, routines: entries } },
        wellbeing,
      ),
    ).toThrow("policy.utility.repertoire.routines[0]: expected an own enumerable data property");
  }
  expect(reads).toBe(0);
  expect(() => validateUtilityPolicy({ ...utility, repertoire }, wellbeing)).not.toThrow();
});

it("shares or competes for finite holders by pack policy with retry, catch-up and journal parity", async () => {
  for (const [mode, stock, expected, ecology] of [
    ["share", 3, { "a-weather": 2, "b-weather": 1 }, null],
    ["compete", 3, { "a-weather": 3 }, null],
    ["share", 1, { "a-weather": 1 }, null],
    ["share", 8, { "a-weather": 3, "b-weather": 3 }, null],
    ["share", 1, { "a-weather": 2, "b-weather": 2 }, "yield"],
    ["share", 3, {}, "spoil"],
    ["compete", 1, { "a-weather": 3, "b-weather": 1 }, "yield"],
    ["compete", 3, {}, "spoil"],
    [null, 1, { "a-weather": 3, "b-weather": 1 }, "yield"],
    [null, 3, {}, "spoil"],
  ] as const) {
    const spec = WITH({
      intervalMs: 10000,
      actors: [
        ["a-weather", null],
        ["b-weather", null],
      ],
      items: [food("bin", [2000, 0], stock)],
      utility: { ...DEFAULT_UTILITY, biteQuantity: 3 },
      ...(ecology === "spoil" ? { perishables: [["bin", 1000, 0]] as const } : {}),
    });
    const base = await utilityWorld(spec);
    const sample = utilitySample(spec);
    if (mode !== null) sample.pack.policy.resourceAccess = [{ objectId: "bin", mode }];
    if (ecology === "yield") {
      const plant = ecologySample(
        baseSpec({
          plants: [
            {
              objectId: "bin",
              bands: ["all"],
              stages: [
                ["young", 0],
                ["mature", 1000],
              ],
              protection: null,
              yieldQuantity: 3,
              initialWetness: 10000,
            },
          ],
        }),
      );
      sample.pack.policy.ecology = plant.pack.policy.ecology;
      sample.initialState.ecology = plant.initialState.ecology;
    }
    const decoded = decodeWorldScenario(sample, base.template.pack.pack.contentHash);
    const pack = decoded.pack;
    const state = {
      ...base.state,
      ...(ecology === "yield" ? { ecology: decoded.initialState.ecology } : {}),
    };
    const template = await scenarioInput(undefined, 0, 32, {}, 32, { pack, initialState: state });
    const world = { ...base, state, template };
    const input = advanceInput(world, "allocation", 1000n);
    expect(executeWorldKernel(input, { mode: "test" })).toEqual(
      executeWorldKernel(input, { mode: "test" }),
    );
    const aggregate = runChain(world, "allocation", 1000n);
    const consumption = Object.fromEntries(
      aggregate.events
        .filter((event) => event.type === "resource.consumed")
        .map((event) => [event.payload.consumerId, event.payload.quantity]),
    );
    expect(consumption).toEqual(expected);
    expect(
      aggregate.world.state.entities.find(({ objectId }) => objectId === "bin")!.resource!.quantity,
    ).toBe(
      (ecology === "yield" ? stock + 3 : ecology === "spoil" ? 0 : stock) -
        Object.values(expected).reduce((total, quantity) => total + quantity, 0),
    );
    const bounded = runChain(world, "bounded-allocation", 1000n, 1, 64);
    const live = runLive(world, "live-allocation", 1000n, 250n);
    expect(bounded.incomplete).toBeGreaterThan(0);
    const tight = [12, 14, 15].map((maxEvents) =>
      runChain(world, `tight-allocation-${maxEvents}`, 1000n, 1024, maxEvents),
    );
    for (const run of [aggregate, bounded, live, ...tight]) {
      expect(decisionsMaterial(run.events)).toEqual(decisionsMaterial(aggregate.events));
      expect(replayWorldEvents(world.state, run.events)).toEqual(run.world.state);
    }
    expect(
      executeWorldKernel(
        {
          ...input,
          partition: {
            ...input.partition,
            revision: aggregate.world.state.revision,
            state: aggregate.world.state,
          },
          simulationTime: aggregate.world.state.simulationTime,
          schedules: aggregate.world.schedules,
        },
        { mode: "test" },
      ),
    ).toMatchObject({ ok: false, error: { code: "revision-conflict" } });
    for (const resourceAccess of [
      [{ objectId: "bin", mode: "unknown" }],
      [
        { objectId: "bin", mode },
        { objectId: "bin", mode },
      ],
      [{ objectId: "bin", mode, typo: true }],
    ])
      expect(() =>
        validateWorldBehaviorPack({ ...pack, policy: { ...pack.policy, resourceAccess } } as never),
      ).toThrow();
  }
});
