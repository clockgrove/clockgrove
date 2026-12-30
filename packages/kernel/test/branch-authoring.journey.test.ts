// test-tier: 0
// test-seconds: 0.2
// test-claim: An authorized branch replays created, updated and removed spaces and a seeded rain
//   value with the author attribution

import {
  authoringCommandType,
  decodeAttributionEnvelope,
  decodeOpaqueId,
} from "@clockgrove/contracts";
import {
  type CompiledAuthoringCommand,
  deriveComfort,
  deriveEnvironmentState,
  fixedPoint,
  reduceWorldEvent,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import {
  type AuthoringKernelInput,
  createDeterministicIdSource,
  executeWorldKernel,
  simulationTimeMs,
  type WorldKernelInput,
  worldRuleCommandEffects,
} from "../src/index.js";
import { requestSuccessorIntent } from "../src/lifecycle/ids.js";
import { composeComponentFixture } from "./component-fixtures/index.js";
import { BATCH_SPEC, ecologyWorld, resourceCommand } from "./ecology.scenario.js";
import { runChain } from "./environment.scenario.js";
import { COINCIDE_SPEC, lifeChain, lifeWorld } from "./lifecycle.scenario.js";
import { scenarioInput, scenarios } from "./weather-needs.scenario.js";
import { scheduledInput } from "./wellbeing.scenario.js";

function authoringInput(
  template: WorldKernelInput,
  payload: CompiledAuthoringCommand["payload"],
  state = template.partition.state,
): AuthoringKernelInput {
  if (template.input.kind !== "command") throw new Error("expected a command");
  const attribution = decodeAttributionEnvelope({
    ...template.attribution,
    principalId: "creator",
    worldMembershipId: "creator-membership",
  });
  const { authorityDecisionId: _authority, ...intent } = attribution;
  const commandId = decodeOpaqueId(payload.opId, "CommandId");
  return {
    ...template,
    attribution,
    partition: { ...template.partition, revision: state.revision, state },
    input: {
      kind: "command",
      command: {
        ...template.input.command,
        commandId,
        expected: { partitionRevision: state.revision },
        type: authoringCommandType(payload),
        attribution: intent,
        payload,
      },
    },
    ids: createDeterministicIdSource({ commandId, eventIndex: 0, randomStream: "routine" }),
  };
}

it("replays attributed space and rain operations in order under branch authoring authority", async () => {
  const template = await scenarioInput(scenarios.weather);
  const region = {
    regionId: "pond",
    version: 1,
    frameId: decodeOpaqueId("zone-ground", "SpatialFrameId"),
    frameVersion: 1,
    shape: { kind: "circle", center: [fixedPoint(5n), fixedPoint(5n)], radius: fixedPoint(2n) },
  } as const;
  const ops: CompiledAuthoringCommand["payload"][] = [
    {
      schemaVersion: 1,
      opId: "make",
      target: "space",
      action: "create",
      id: "pond",
      symbol: null,
      region,
    },
    {
      schemaVersion: 1,
      opId: "resize",
      target: "space",
      action: "update",
      id: { id: "pond" },
      region: { ...region, shape: { ...region.shape, radius: fixedPoint(3n) } },
    },
    {
      schemaVersion: 1,
      opId: "rain",
      action: "seed",
      kind: "environment",
      field: "weather.rainIntensity",
      value: 6400,
    },
    { schemaVersion: 1, opId: "remove", target: "space", action: "remove", id: { id: "pond" } },
  ];
  let state = template.partition.state;
  for (const payload of ops) {
    const step = authoringInput(template, payload, state);
    expect(executeWorldKernel(step).ok).toBe(false);
    const accepted = executeWorldKernel({ ...step, branchAuthoringAuthorized: true });
    if (!accepted.ok) throw new Error(JSON.stringify(accepted.error));
    expect(accepted.result.events.at(-1)).toMatchObject({
      type: payload.action === "seed" ? "weather.changed" : "space.authored",
      attribution: {
        authorityDecisionId: step.attribution.authorityDecisionId,
        principalId: "creator",
        worldMembershipId: "creator-membership",
      },
    });
    expect(accepted.result.events.reduce(reduceWorldEvent, state)).toEqual(accepted.result.state);
    state = accepted.result.state;
    if ("region" in payload)
      expect(state.spatialRegions?.find((r) => r.regionId === "pond")).toEqual(payload.region);
  }
  expect(state.spatialRegions?.find((r) => r.regionId === "pond")).toBeUndefined();
  expect(state.weather.rainIntensity).toBe(6400);
});

it("enters a newly authored needs actor into the ordinary decision queue at creation time", async () => {
  const fixture = composeComponentFixture("weather", false, false, undefined, 3000);
  const life = await lifeWorld(COINCIDE_SPEC);
  const policy = {
    ...fixture.scenario.pack.policy,
    environment: life.template.pack.pack.policy.environment!,
    wellbeing: { ...life.template.pack.pack.policy.wellbeing!, urgentHunger: 3000 },
    lifecycle: life.template.pack.pack.policy.lifecycle!,
  };
  const time = simulationTimeMs(policy.decisionIntervalMs);
  const scenario = {
    ...fixture.scenario,
    pack: { ...fixture.scenario.pack, policy },
    initialState: {
      ...fixture.scenario.initialState,
      simulationTime: time,
      environment: deriveEnvironmentState(policy.environment, time),
      wellbeing: {
        entries: [
          {
            ...life.state.wellbeing!.entries[0]!,
            objectId: decodeOpaqueId("subject", "ObjectId"),
            integratedAt: simulationTimeMs(0n),
            health: 10000,
            comfort: deriveComfort(
              fixture.scenario.initialState.entities.find((e) => e.objectId === "subject")!.actor!,
            ).comfort,
          },
        ],
      },
      lifecycle: {
        households: ["subject"],
        entries: [
          {
            ...life.state.lifecycle!.entries[0]!,
            objectId: decodeOpaqueId("subject", "ObjectId"),
            householdId: "subject",
            bornAt: time,
            stageIndex: 0,
            parentIds: [],
          },
        ],
      },
    },
  };
  const template = await scenarioInput(null, 0, 32, {}, 32, scenario);
  const seededTemplate = { ...template, randomState: life.template.randomState };
  const input = authoringInput(seededTemplate, {
    schemaVersion: 1,
    opId: "resident",
    action: "create",
    target: "entity",
    id: "new-resident",
    symbol: null,
    archetypeId: "weather.resident@1",
    spaceId: { id: "weather-space" },
    locationId: { id: "primary-cover" },
  });
  const created = executeWorldKernel({
    ...input,
    branchAuthoringAuthorized: true,
    branchAuthoringDefinitions: { ...fixture.sources, assets: [] },
  });
  if (!created.ok) throw new Error(JSON.stringify(created.error));
  const { state, schedules, scheduleMutations } = created.result;
  const item = schedules.find((s) => s.payload.objectId === "new-resident");
  expect(item).toMatchObject({
    kind: "world.decision",
    dueAt: state.simulationTime,
    timelineId: state.timelineId,
    ownerPartitionId: state.partitionId,
  });
  expect(scheduleMutations).toEqual([expect.objectContaining({ kind: "upsert", item })]);
  expect(created.result.events).toEqual([
    expect.objectContaining({
      type: "object.created",
      attribution: expect.objectContaining({
        authorityDecisionId: input.attribution.authorityDecisionId,
      }),
    }),
    expect.objectContaining({
      type: "comfort.changed",
      payload: { objectId: "new-resident", comfort: "uncomfortable", causes: ["hunger"] },
    }),
  ]);
  expect(created.result.events.reduce(reduceWorldEvent, template.partition.state)).toEqual(state);
  expect(state.wellbeing?.entries.find((e) => e.objectId === "new-resident")).toMatchObject({
    health: 10000,
    comfort: "uncomfortable",
    integratedAt: time,
  });
  expect(
    state.entities
      .find((e) => e.objectId === "new-resident")!
      .actor!.meters.find((m) => m.name === "thirst")!.value,
  ).toBe(0);
  expect(state.lifecycle?.entries.find((e) => e.objectId === "new-resident")).toEqual({
    objectId: "new-resident",
    householdId: "new-resident",
    parentIds: [],
    generation: 0,
    bornAt: time,
    stageIndex: 0,
    conceptions: 0,
    lastBirthAt: null,
    gestation: null,
    death: null,
  });
  expect(state.entities.find((e) => e.objectId === "new-resident")?.actor?.integratedAt).toBe(
    scenario.initialState.simulationTime,
  );
  if (!item) throw new Error("authored resident needs its first scheduled decision");
  const decision = executeWorldKernel(
    scheduledInput({ template: seededTemplate, state, schedules }, item),
  );
  if (!decision.ok) throw new Error(JSON.stringify(decision.error));
  expect(decision.result.events).toContainEqual(
    expect.objectContaining({
      type: "routine.selected",
      payload: expect.objectContaining({ objectId: "new-resident" }),
    }),
  );
});

it("applies a referenced successor rule to future deaths and preserves the rule of an earlier death", async () => {
  const base = await lifeWorld(COINCIDE_SPEC);
  const policyRef = "fixture.preview-successor@1";
  const rule = "eldest-kin";
  const reference = (
    state: typeof base.state,
    action: "create" | "update" | "remove" = "update",
    schedules = base.schedules,
  ) => {
    const common = {
      opId: `succession-${action}`,
      schemaVersion: 1,
      target: "policy-reference",
    } as const;
    const slot = "lifecycle.successor";
    const op =
      action === "remove"
        ? { ...common, action, id: { id: slot } }
        : action === "create"
          ? { ...common, action, id: slot, symbol: null, policyRef }
          : { ...common, action, id: { id: slot }, policyRef };
    const step = authoringInput(base.template, op, state);
    const result = executeWorldKernel({
      ...step,
      simulationTime: state.simulationTime,
      schedules,
      branchAuthoringAuthorized: true,
      branchAuthoringDefinitions: {
        archetypes: [],
        traits: [],
        assets: [],
        successorPolicies: [{ policyRef, rule }],
      },
    });
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    expect(result.result.events[0]).toMatchObject(
      action === "remove"
        ? { type: "policy.successor-unreferenced", payload: { slot } }
        : { type: "policy.successor-referenced", payload: { policyRef, rule } },
    );
    return result.result.state;
  };
  const ordinary = lifeChain(base, "same-advance", 1n);
  const amended = lifeChain({ ...base, state: reference(base.state) }, "same-advance", 1n);
  const intent = (events: typeof ordinary.events) => {
    const event = events.find((event) => event.type === "lifecycle.successor-intended");
    if (event?.type !== "lifecycle.successor-intended")
      throw new Error("expected a successor intent");
    return event.payload;
  };
  const original = intent(ordinary.events);
  const changed = intent(amended.events);
  expect(changed).toMatchObject({ objectId: original.objectId, rule });
  expect(changed.successorId).not.toBe(original.successorId);
  expect(
    requestSuccessorIntent(amended.world.state, base.template.pack.pack.policy, changed.objectId),
  ).toMatchObject({ rule, successorId: changed.successorId });
  expect(
    requestSuccessorIntent(
      reference(ordinary.world.state, "update", ordinary.world.schedules),
      base.template.pack.pack.policy,
      original.objectId,
    ),
  ).toMatchObject({ rule: original.rule, successorId: original.successorId });
  const disabled = reference(base.state, "remove");
  const without = lifeChain({ ...base, state: disabled }, "same-advance", 1n);
  expect(without.events.some((event) => event.type === "lifecycle.died")).toBe(true);
  expect(without.events.some((event) => event.type === "lifecycle.successor-intended")).toBe(false);
  expect(
    requestSuccessorIntent(
      reference(without.world.state, "create", without.world.schedules),
      base.template.pack.pack.policy,
      original.objectId,
    ),
  ).toMatchObject({ code: "precondition-failed", path: "policy.lifecycle.successorRule" });
  const restored = lifeChain({ ...base, state: reference(disabled, "create") }, "same-advance", 1n);
  expect(intent(restored.events)).toEqual(changed);
});

it("replays creation, reassignment and removal of one installed asset binding", async () => {
  const fixture = composeComponentFixture("weather");
  const template = await scenarioInput(null, 0, 32, {}, 32, fixture.scenario);
  const id = "resident-image";
  let state = template.partition.state;
  const op = (payload: CompiledAuthoringCommand["payload"]) =>
    executeWorldKernel({
      ...authoringInput(template, payload, state),
      branchAuthoringAuthorized: true,
      branchAuthoringDefinitions: { ...fixture.sources, assets: ["resident-dry", "resident-wet"] },
    });
  const initial = {
    opId: "bind",
    schemaVersion: 1,
    action: "create",
    target: "asset-binding",
    id,
    symbol: null,
    subjectId: { id: "subject" },
    assetId: "resident-dry",
  } as const;
  const update = {
    opId: "rebind",
    schemaVersion: 1,
    action: "update",
    target: "asset-binding",
    id: { id },
    subjectId: { id: "primary-cover" },
    assetId: "resident-wet",
  } as const;
  const remove = {
    opId: "unbind",
    schemaVersion: 1,
    action: "remove",
    target: "asset-binding",
    id: { id },
  } as const;
  expect(op(update).ok).toBe(false);
  for (const [payload, type] of [
    [initial, "asset.bound"],
    [update, "asset.rebound"],
    [remove, "asset.unbound"],
  ] as const) {
    const r = op(payload);
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    expect(r.result.events).toEqual([
      expect.objectContaining({
        type,
        attribution: expect.objectContaining({ principalId: "creator" }),
      }),
    ]);
    expect(r.result.events.reduce(reduceWorldEvent, state)).toEqual(r.result.state);
    state = r.result.state;
    expect(state.assetBindings).toEqual(
      payload.action === "remove"
        ? []
        : [{ bindingId: id, subjectId: payload.subjectId.id, assetId: payload.assetId }],
    );
  }
  expect(op(remove).ok).toBe(false);
});

it("reduces wetness through an authored coat and preserves its identity through replay and retyping", async () => {
  const fixture = composeComponentFixture("weather");
  const template = await scenarioInput(null, 0, 32, {}, 32, {
    ...fixture.scenario,
    initialState: { ...fixture.scenario.initialState, weather: { rainIntensity: 10000 } },
  });
  const original = template.partition.state;
  const coat = "clockgrove.weather-exposure";
  const op = (
    state: typeof original,
    payload: CompiledAuthoringCommand["payload"],
    schedules = template.schedules,
  ) => {
    const result = executeWorldKernel({
      ...authoringInput(template, payload, state),
      simulationTime: state.simulationTime,
      schedules,
      branchAuthoringAuthorized: true,
      branchAuthoringDefinitions: {
        ...fixture.sources,
        assets: [],
        componentTypes: [`${coat}@1`, "clockgrove.shelter@1"],
      },
    });
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    expect(result.result.events.reduce(reduceWorldEvent, state)).toEqual(result.result.state);
    return result.result.state;
  };
  const component = {
    schemaVersion: 1,
    opId: "coat",
    target: "component",
    entityId: { id: "subject" },
    componentType: coat,
    componentVersion: 1,
  } as const;
  const coatOperation = {
    ...component,
    action: "create",
    id: "raincoat",
    symbol: null,
    value: { rainProtection: 10000 },
  } as const;
  const coated = op(original, coatOperation);
  const via = (state: typeof original, schedules = template.schedules) =>
    runChain({ template, state, schedules }, "ordinary-rain", 60000n)
      .world.state.entities.find((e) => e.objectId === "subject")!
      .actor!.meters.find((m) => m.name === "wetness")!.value;
  expect(via(original)).toBeGreaterThan(via(coated));
  const retyped = op(coated, {
    schemaVersion: 1,
    opId: "retype",
    action: "update",
    target: "entity",
    id: { id: "subject" },
    archetypeId: "weather.resident@1",
    spaceId: { id: "weather-space" },
    locationId: null,
  });
  expect(via(retyped)).toBe(via(coated));
  const half = runChain(
    { template, state: original, schedules: template.schedules },
    "first-rain",
    30000n,
  ).world;
  const late = op(half.state, coatOperation, half.schedules);
  const wet = via(late, half.schedules);
  expect(wet).toBeGreaterThan(via(coated));
  expect(wet).toBeLessThan(via(original));
  const reduced = op(retyped, {
    ...component,
    action: "update",
    id: { id: "raincoat" },
    value: { rainProtection: 5000 },
  });
  expect(via(reduced)).toBeGreaterThan(via(coated));
  const removed = op(reduced, {
    schemaVersion: 1,
    opId: "uncoat",
    target: "component",
    action: "remove",
    id: { id: "raincoat" },
  });
  expect(via(removed)).toBe(via(original));
  const primary = decodeOpaqueId("primary-cover", "ObjectId");
  const occupied = {
    ...original,
    entities: original.entities.map((e) =>
      e.objectId === "subject" ? { ...e, locationId: primary } : e,
    ),
  };
  const released = op(occupied, {
    schemaVersion: 1,
    opId: "release",
    target: "component",
    action: "remove",
    id: { id: `${primary}/clockgrove.shelter@1` },
  });
  expect(released.entities.find((e) => e.objectId === "subject")?.locationId).toBe(
    "secondary-cover",
  );
  expect(released.entities.find((e) => e.objectId === primary)?.shelter).toBeUndefined();
});

it("refuses authored resource seeds into an existing perishable batch and replays a fresh batch", async () => {
  const world = await ecologyWorld(BATCH_SPEC);
  const template = {
    ...world.template,
    pack: {
      ...world.template.pack,
      pack: {
        ...world.template.pack.pack,
        policy: { ...world.template.pack.pack.policy, previewSeedStock: { food: "plain-crate" } },
      },
    },
  };
  template.policies = { ...template.policies, policy: template.pack.pack.policy };
  const before = template.partition.state;
  const seed = (id: string) =>
    executeWorldKernel({
      ...authoringInput(template, {
        schemaVersion: 1,
        opId: `seed-${id}`,
        action: "seed",
        kind: "resource",
        entityId: { id },
        quantity: 1n,
      }),
      branchAuthoringAuthorized: true,
    });
  const ordinary = executeWorldKernel(
    resourceCommand(
      world,
      "resource.transfer",
      { fromObjectId: "plain-crate", toObjectId: "full-bowl", kind: "food", quantity: 1 },
      "ordinary-batch",
    ),
  );
  const refused = seed("full-bowl");
  expect(ordinary.ok).toBe(false);
  if (ordinary.ok || refused.ok)
    throw new Error("existing perishable batches must refuse transfers");
  expect(refused.error).toEqual(ordinary.error);
  expect(refused.error).toMatchObject({
    code: "precondition-failed",
    path: "payload.toObjectId",
    check: "resource.perishable-single-batch@1",
  });
  expect(template.partition.state).toEqual(before);
  const accepted = seed("empty-bowl");
  if (!accepted.ok) throw new Error(JSON.stringify(accepted.error));
  expect(accepted.result.events.reduce(reduceWorldEvent, before)).toEqual(accepted.result.state);
  expect(
    accepted.result.state.entities.find((e) => e.objectId === "plain-crate")?.resource?.quantity,
  ).toBe(4);
  expect(
    accepted.result.state.entities.find((e) => e.objectId === "empty-bowl")?.resource?.quantity,
  ).toBe(1);
  expect(
    accepted.result.state.ecology?.perishables.find((e) => e.objectId === "empty-bowl"),
  ).toMatchObject({ arrivedAt: 0n });
});

it("exposes the registered rule intent versions and their possible settlement effects", () => {
  const effects = worldRuleCommandEffects();
  for (const [type, eventType] of [
    ["portal.open", "portal.opened"],
    ["portal.close", "portal.closed"],
  ]) {
    expect(effects.find((effect) => effect.type === type)).toEqual({
      type,
      version: 1,
      emits: [{ eventType, eventVersion: 1 }],
      moves: false,
      quantities: [],
    });
  }
  const weather = effects.find((effect) => effect.type === "world.weather.set");
  expect(weather).toMatchObject({
    version: 2,
    moves: false,
    quantities: expect.arrayContaining(["needs.hunger", "needs.wetness", "resource.quantity"]),
  });
  expect(weather?.emits).toEqual(
    expect.arrayContaining(
      [
        "weather.changed",
        "needs.changed",
        "wellbeing.integrated",
        "growth.integrated",
        "resource.weather-integrated",
      ].map((eventType) => ({ eventType, eventVersion: 1 })),
    ),
  );
  expect(effects.map((effect) => effect.type)).not.toContain("world.advance");
});
