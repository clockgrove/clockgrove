// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 4
// test-claim: A world refuses the 12,801st actor, a portal host past the entity bound and a creation
//   that would strand a pending birth, by name, and checks nested containment in linear time
import {
  authoringCommandType,
  decodeAttributionEnvelope,
  decodeOpaqueId,
} from "@clockgrove/contracts";
import {
  type CompiledAuthoringCommand,
  createWorldState,
  fixedPoint,
  LIFECYCLE_MAX_ENTRIES,
  WORLD_MAX_THINGS,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import {
  type AuthoringKernelInput,
  createDeterministicIdSource,
  executeWorldKernel,
  type WorldKernelInput,
} from "../src/index.js";
import { composeComponentFixture } from "./component-fixtures/index.js";
import { containmentFixture, containmentInput, fixturePayload } from "./containment.scenario.js";
import { lifeChain, lifeWorld, SURE_SPEC } from "./lifecycle.scenario.js";
import { scenarioInput, stateHash } from "./weather-needs.scenario.js";

const limit = { code: "precondition-failed", path: "state.entities" };
const fixture = composeComponentFixture("weather");
const initial = fixture.scenario.initialState;
const definitions = { ...fixture.sources, assets: [] };

function copies(sourceId: string, count: number): WorldEntity[] {
  const source = initial.entities.find((entity) => entity.objectId === sourceId)!;
  return Array.from({ length: count }, (_, i) => ({
    ...source,
    objectId: decodeOpaqueId(`${sourceId}-${i}`, "ObjectId"),
  }));
}

function weatherWorld(entities: WorldEntity[], extra: Partial<WorldState> = {}) {
  const initialState = createWorldState({
    ...initial,
    ...extra,
    entities: [...initial.entities, ...entities],
  });
  return scenarioInput(null, 0, 32, {}, 32, { ...fixture.scenario, initialState });
}

function authored(
  template: WorldKernelInput,
  payload: CompiledAuthoringCommand["payload"],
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
    input: {
      kind: "command",
      command: {
        ...template.input.command,
        commandId,
        type: authoringCommandType(payload),
        attribution: intent,
        payload,
      },
    },
    ids: createDeterministicIdSource({ commandId, eventIndex: 0, randomStream: "routine" }),
    branchAuthoringAuthorized: true,
    branchAuthoringDefinitions: definitions,
  };
}

const entityCreate = (archetypeId: string) =>
  ({
    schemaVersion: 1,
    opId: `make-${archetypeId}`,
    action: "create",
    target: "entity",
    id: `new-${archetypeId}`,
    symbol: null,
    archetypeId,
    spaceId: { id: "weather-space" },
    locationId: { id: "subject-0" },
  }) as CompiledAuthoringCommand["payload"];

const frameId = initial.spatialFrames[0]!.frameId;
const region = (regionId: string) =>
  ({
    regionId,
    version: 1,
    frameId,
    frameVersion: 1,
    shape: { kind: "circle", center: [fixedPoint(0n), fixedPoint(0n)], radius: fixedPoint(5n) },
  }) as const;
const portal = {
  schemaVersion: 1,
  opId: "door",
  target: "portal",
  action: "create",
  id: "door",
  symbol: null,
  fromSpaceId: { id: "weather-space" },
  toSpaceId: { id: "porch" },
} as CompiledAuthoringCommand["payload"];

// An all-resident world leaves no space for the weather fixture's two covers.
function residents(count: number) {
  const initialState = createWorldState({
    ...initial,
    entities: copies("subject", count),
    spatialRegions: [region("weather-space"), region("porch")],
  } as WorldState);
  return scenarioInput(null, 0, 32, {}, 32, { ...fixture.scenario, initialState });
}

it("a full town refuses another actor by name and leaves room for objects only below capacity", async () => {
  const template = await residents(12_800);
  expect(template.partition.state.entities.filter((e) => e.needs !== undefined)).toHaveLength(
    12_800,
  );
  const actor = executeWorldKernel(authored(template, entityCreate("weather.resident@1")));
  expect(actor.ok ? undefined : actor.error).toMatchObject({
    ...limit,
    check: "world.actor-limit@1",
  });
  const cover = executeWorldKernel(
    authored(await weatherWorld(copies("subject", 12_799 - initial.entities.length)), {
      ...entityCreate("weather.cover@1"),
      locationId: { id: "primary-cover" },
    } as CompiledAuthoringCommand["payload"]),
  );
  if (!cover.ok) throw new Error(JSON.stringify(cover.error));
  expect(cover.result.state.entities.length).toBe(12_800);
});

it("a portal host that would be the 12,801st actor is refused by name, and the state is unchanged", async () => {
  const create = async (count: number) => {
    const template = await residents(count);
    const before = await stateHash(template.partition.state);
    const result = executeWorldKernel({
      ...authored(template, portal),
      branchAuthoringDefinitions: { ...definitions, portalArchetypes: ["weather.resident@1"] },
    });
    expect(await stateHash(template.partition.state)).toBe(before);
    return result;
  };

  const full = await create(LIFECYCLE_MAX_ENTRIES);
  expect(full.ok ? undefined : full.error).toMatchObject({
    ...limit,
    check: "world.actor-limit@1",
  });
  const below = await create(LIFECYCLE_MAX_ENTRIES - 1);
  if (!below.ok) throw new Error(JSON.stringify(below.error));
  const made = below.result.state.entities.filter((e) => e.needs !== undefined);
  expect(made.length).toBe(LIFECYCLE_MAX_ENTRIES);
  expect(made.find((e) => e.objectId === "door")?.portal).toBeDefined();
});

it("a pending birth keeps its lifecycle slot, so a world of 12,799 actors refuses another", async () => {
  // Take the real conception before filling the remaining slots. This test exercises
  // authoring and reservations without dispatching a town of unrelated decisions.
  const founder = lifeChain(await lifeWorld(SURE_SPEC), "conceive", 1000n).world;
  const start = await lifeWorld({
    ...SURE_SPEC,
    actors: [
      ...SURE_SPEC.actors,
      ...Array.from({ length: 12_798 }, (_, i) => [`b-${i}`, null] as const),
    ],
    lifecycle: { ...SURE_SPEC.lifecycle, maxPopulation: 12_800 },
  });
  const lifecycle = start.state.lifecycle!;
  const conceived = {
    ...start,
    schedules: start.schedules.map((item) => ({ ...item, dueAt: founder.state.simulationTime })),
    state: createWorldState({
      ...start.state,
      simulationTime: founder.state.simulationTime,
      environment: founder.state.environment!,
      lifecycle: {
        ...lifecycle,
        entries: [
          founder.state.lifecycle!.entries[0]!,
          ...lifecycle.entries
            .slice(1)
            .map((entry) => ({ ...entry, bornAt: founder.state.simulationTime })),
        ],
      },
    }),
  };
  const create = (world: typeof start) => {
    expect(world.state.entities.filter((e) => e.needs !== undefined)).toHaveLength(
      LIFECYCLE_MAX_ENTRIES - 1,
    );
    const template = {
      ...world.template,
      partition: {
        ...world.template.partition,
        state: world.state,
        revision: world.state.revision,
      },
      schedules: world.schedules,
      randomState: world.random,
      simulationTime: world.state.simulationTime,
    };
    const input = authored(template, {
      ...entityCreate("weather.resident@1"),
      spaceId: { id: "zone" },
      locationId: { id: "a-resident" },
    } as CompiledAuthoringCommand["payload"]);
    if (input.input.kind !== "command") throw new Error("expected a command");
    const command = {
      ...input.input.command,
      expected: { partitionRevision: world.state.revision },
    };
    return executeWorldKernel({ ...input, input: { kind: "command", command } });
  };

  expect(conceived.state.lifecycle!.entries.filter((e) => e.gestation !== null)).toHaveLength(1);
  const reserved = create(conceived);
  expect(reserved.ok ? undefined : reserved.error).toMatchObject({
    ...limit,
    check: "world.actor-limit@1",
  });
  const free = create(start);
  expect(free.ok ? undefined : free.error.check).not.toBe("world.actor-limit@1");
});

it("rejects an oversized town before authoring and enforces the shared limit at capacity", async () => {
  const over = await residents(12_801);
  const cover = executeWorldKernel(authored(over, entityCreate("weather.cover@1")));
  expect(cover.ok ? undefined : cover.error).toMatchObject({
    ...limit,
    check: "world.entity-budget-and-pinned-archetypes@1",
  });
  const within = await residents(12_800);
  const full = executeWorldKernel(authored(within, entityCreate("weather.cover@1")));
  expect(full.ok ? undefined : full.error).toMatchObject({
    ...limit,
    check: "world.entity-limit@1",
  });
});

it("a full world refuses a portal that needs a new host by name, and takes it one below", async () => {
  const create = async (count: number) => {
    const template = await weatherWorld(copies("primary-cover", count - initial.entities.length), {
      spatialRegions: [region("weather-space"), region("porch")],
    } as Partial<WorldState>);
    expect(template.partition.state.entities.length).toBe(count);
    return executeWorldKernel({
      ...authored(template, portal),
      branchAuthoringDefinitions: { ...definitions, portalArchetypes: ["weather.cover@1"] },
    });
  };

  const full = await create(WORLD_MAX_THINGS);
  expect(full.ok ? undefined : full.error).toMatchObject({
    ...limit,
    check: "world.entity-limit@1",
  });
  const below = await create(WORLD_MAX_THINGS - 1);
  if (!below.ok) throw new Error(JSON.stringify(below.error));
  expect(below.result.state.entities.length).toBe(WORLD_MAX_THINGS);
  expect(below.result.state.entities.find((e) => e.objectId === "door")?.portal).toBeDefined();
});

it("a pending birth keeps its room, so a world one below the limit refuses the next object", async () => {
  const start = await lifeWorld(SURE_SPEC);
  const { world } = lifeChain(start, "conceive", 1000n);
  const gestating = world.state.lifecycle!.entries.filter((e) => e.gestation !== null).length;
  expect(gestating).toBe(1);
  const pack = {
    ...world.template.pack.pack,
    archetypes: [...world.template.pack.pack.archetypes, "fixture.object@1"],
  };
  const base: WorldKernelInput = {
    ...world.template,
    pack: { ...world.template.pack, pack: { ...pack, contentHash: await stateHash(pack) } },
    schedules: world.schedules,
    randomState: world.random,
    simulationTime: world.state.simulationTime,
  };
  const at = (count: number): WorldKernelInput => {
    const padding = Array.from({ length: count - world.state.entities.length }, (_, i) => {
      const { spatial, ...object } = fixturePayload(base, `o-${i}`).object;
      return { ...object, ...spatial };
    });
    const state = createWorldState({
      ...world.state,
      entities: [...world.state.entities, ...padding],
    } as never);
    return { ...base, partition: { ...base.partition, state, revision: state.revision } };
  };

  const create = (count: number) =>
    executeWorldKernel(
      containmentInput(at(count), "object.create", fixturePayload(base, "one-more")),
      { mode: "test" },
    );
  const full = create(WORLD_MAX_THINGS - gestating);
  expect(full.ok ? undefined : full.error).toMatchObject({
    ...limit,
    check: "world.entity-limit@1",
  });
  const room = create(WORLD_MAX_THINGS - gestating - 1);
  if (!room.ok) throw new Error(JSON.stringify(room.error));
});

it("checking containment walks a chain of nested containers once", async () => {
  const base = await containmentFixture();
  const chain = (length: number): WorldKernelInput => {
    const entities = Array.from({ length }, (_, i) => {
      const { spatial, ...object } = fixturePayload(base, `c-${i}`, undefined, 1).object;
      const containerId = i === 0 ? {} : { containerId: `c-${i - 1}` };
      return { ...object, ...spatial, containment: { ...object.containment, ...containerId } };
    });
    const state = createWorldState({ ...base.partition.state, entities } as never);
    return { ...base, partition: { ...base.partition, state, revision: state.revision } };
  };
  const worlds = [chain(1_000), chain(10_000)] as const;
  const time = (world: WorldKernelInput) => {
    const started = performance.now();
    const outcome = executeWorldKernel(
      containmentInput(world, "object.create", fixturePayload(base, "new-root")),
      { mode: "test" },
    );
    const elapsed = performance.now() - started;
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
    return elapsed;
  };
  const samples: [number[], number[]] = [[], []];
  for (let round = 0; round < 5; round++) worlds.forEach((w, i) => samples[i]!.push(time(w)));
  const [small, large] = samples.map((s) => s.sort((a, b) => a - b)[2]!);
  expect(large! / small!).toBeLessThanOrEqual(30);
});
