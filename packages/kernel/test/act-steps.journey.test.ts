// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 9
// test-claim: One act, a put into a container among them, its undo, a look for due work, a replayed
//   event and a look take the same counted steps at 128, 1,280, 12,800 and 50,000 things, acts on a
//   place agree with the whole world, and each reports all it read, a refused one and one on the
//   whole state too
import { decodeAttributionEnvelope, type ObjectId, type SpaceId } from "@clockgrove/contracts";
import {
  createWorldState,
  parseSpatialRegion,
  reduceWorldEvent,
  type WorldEvent,
  type WorldState,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import {
  canonicalSerialize,
  countListingSteps,
  executeWorldKernel,
  fingerprintOfRows,
  indexVisitorMap,
  LiveWorld,
  type LiveWorldSteps,
  lookAsVisitor,
  lookAsVisitorOnLiveWorld,
  openLiveWorld,
  type Possession,
  RowStore,
  thingsOf,
  usesVisitorSenses,
  type VisitorMap,
  type WorldKernelInput,
  worldRows,
  worldStateFingerprint,
} from "../src/index.js";
import { containmentFixture, containmentInput, fixturePayload } from "./containment.scenario.js";
import { SCRIPTED_SPEC, SNACK_SPEC, utilityWorld } from "./decisions.scenario.js";
import {
  BATCH_SPEC,
  CEDAR_SPEC,
  ecologySample,
  ecologyWorld,
  MIXED_SPEC,
} from "./ecology.scenario.js";
import {
  commandInput,
  type EnvironmentWorld,
  environmentWorld,
  KINDS_SPEC,
} from "./environment.scenario.js";
import { lifeWorld, lifeWorldFromSample, SURE_SPEC } from "./lifecycle.scenario.js";
import { scenarioInput, scenarios } from "./weather-needs.scenario.js";

const SIZES = [128, 1_280, 12_800, 50_000] as const;
const FAR_SPACES = 8;
const frame = { frameId: "zone-ground", frameVersion: 1 };
const same = (left: unknown, right: unknown) =>
  expect(canonicalSerialize(left)).toBe(canonicalSerialize(right));

/** The weather scenario's yard: a movable den, a porch step and a resident, in space "zone". */
async function yard(): Promise<WorldKernelInput> {
  const sample = scenarios.weather;
  const base = await scenarioInput({
    ...sample,
    initialState: {
      ...sample.initialState,
      entities: sample.initialState.entities.map((entity) =>
        entity.objectId === "subject"
          ? entity
          : {
              ...entity,
              physics: {
                movable: entity.objectId === "den-mouth",
                mass: 320,
                material: "granite",
                shape: "sphere",
                breakable: false,
              },
            },
      ),
    },
  });
  const state = createWorldState({
    ...base.partition.state,
    spatialRegions: [
      parseSpatialRegion({
        ...frame,
        regionId: "yard",
        version: 1,
        shape: { kind: "rectangle", min: [-10n, -10n], max: [10n, 10n] },
      }),
    ],
  });
  // Random streams, so an act can be given one that cannot be copied.
  const { randomState } = await containmentFixture();
  return { ...base, randomState, partition: { ...base.partition, state } };
}

/** The yard with `size` things: the rest are shelters spread over other spaces, some movable. */
function worldOf(base: WorldState, size: number): WorldState {
  const step = base.entities.find((entity) => entity.objectId === "porch-step")!;
  const far = Array.from({ length: size - base.entities.length }, (_, index) => ({
    ...step,
    objectId: farId(index),
    spaceId: `far-${index % FAR_SPACES}`,
    physics: { ...step.physics!, movable: index % 3 === 0 },
  }));
  return createWorldState({ ...base, entities: [...base.entities, ...far] } as WorldState);
}

/** Settling an object at `(x, y)`, as a visitor in the object's space. */
function settle(
  base: WorldKernelInput,
  state: WorldState,
  objectId: string,
  [x, y]: readonly [number, number],
  id: string,
  /** The object's space, for a `state` that is a live world's stand-in, which holds no things. */
  space?: string,
): ReturnType<typeof containmentInput> {
  const spaceId = space ?? state.entities.find((entity) => entity.objectId === objectId)!.spaceId;
  const attribution = decodeAttributionEnvelope({
    ...base.attribution,
    principalId: "visitor",
    effectiveActorId: "visitor",
  });
  const { authorityDecisionId: _decision, ...intent } = attribution;
  const world = {
    ...base,
    attribution,
    authorizedSpaceId: spaceId as SpaceId,
    partition: { ...base.partition, revision: state.revision, state },
    simulationTime: state.simulationTime,
  };
  const input = containmentInput(
    world,
    "object.move_within_space",
    { schemaVersion: 1, objectId, pose: { ...frame, coordinates: [String(x), String(y)] } },
    id,
  );
  if (input.input.kind !== "command") throw new Error("command required");
  return {
    ...input,
    input: { ...input.input, command: { ...input.input.command, attribution: intent } },
  };
}

/** A random stream that passes validation but cannot be copied: the act is refused after its rows are written. */
function uncopyable<T extends WorldKernelInput | ReturnType<typeof containmentInput>>(input: T): T {
  const [name, stream] = Object.entries(input.randomState)[0]!;
  return {
    ...input,
    randomState: {
      ...input.randomState,
      [`${name}-odd`]: { ...stream, name: `${name}-odd`, state: { length: 1 } },
    },
  } as unknown as T;
}

/** The look for due work an owner makes before an act on a running clock: a lazy advance. */
const lookForDueWork = (world: EnvironmentWorld, id: string, ms: bigint) =>
  commandInput(world, "world.advance", id, {
    targetTime: world.state.simulationTime + ms,
    maxInputs: 64,
    maxEvents: 4_096,
    lazy: true,
  });

const label = (id: string) => ({ id, name: id, description: id });
const farId = (index: number) => `far-${String(index).padStart(5, "0")}`;

/**
 * The pack's map for a world of `size` things: every thing described, and far-0's flames lighting
 * the yard, which the pack keeps lit, so far-0's things cannot change what a look there sees.
 */
function mapOf(size: number): VisitorMap {
  return {
    entrySpaceId: "zone",
    spaces: [
      { ...label("zone"), exits: [] },
      ...Array.from({ length: FAR_SPACES }, (_, index) => ({
        ...label(`far-${index}`),
        exits: [],
        ...(index === 0 ? { lights: ["zone"] } : {}),
      })),
    ],
    entities: [
      label("den-mouth"),
      label("porch-step"),
      ...Array.from({ length: size - 3 }, (_, index) => label(farId(index))),
    ],
  } as unknown as VisitorMap;
}

/** Half the far things, held by someone who is not looking. */
function possessionsOf(size: number): readonly Possession[] {
  return Object.freeze(
    Array.from({ length: size / 2 }, (_, index) => ({
      objectId: farId(index) as ObjectId,
      holder: { kind: "persona", personaId: "keeper" },
    })) as unknown as Possession[],
  );
}

function delta(before: LiveWorldSteps, after: LiveWorldSteps): LiveWorldSteps {
  return Object.fromEntries(
    Object.entries(after).map(([name, count]) => [
      name,
      count - before[name as keyof LiveWorldSteps],
    ]),
  ) as unknown as LiveWorldSteps;
}

/** What `run` takes, with the fingerprint it leaves: rows are hashed when that is read. */
function measure<T>(live: LiveWorld, run: () => T): { result: T; steps: LiveWorldSteps } {
  void live.fingerprint;
  const before = live.steps();
  const result = run();
  void live.fingerprint;
  return { result, steps: delta(before, live.steps()) };
}

it("an act, its undo, one replayed event and a look take the same steps at 128, 1,280, 12,800 and 50,000 things", async () => {
  const base = await yard();
  const counted: unknown[] = [];
  for (const size of SIZES) {
    const policy = mapOf(size);
    // The pack's own look indexes are built with the pack, as a host loads it. No look runs, and
    // nothing indexes the possessions, before the look is counted.
    indexVisitorMap(policy);
    let possessions = possessionsOf(size);
    // Whether visitors' senses matter is the pack's to say once, not each look's to ask of every item.
    expect(countListingSteps(() => usesVisitorSenses({ ...policy })).steps).toEqual({
      visited: 0,
      lookups: 1,
    });
    // The possessions' owner keeps who holds what as a lookup, built once.
    const holders = new Map(possessions.map((p) => [p.objectId as string, p.holder] as const));
    const initial = worldOf(base.partition.state, size);
    const live = LiveWorld.from(initial);
    const start = live.state;

    // One act: the den is settled elsewhere in the yard.
    const move = settle(base, start, "den-mouth", [-10, 4], "settle");
    const act = measure(live, () => executeWorldKernel(move, { mode: "production", live }));
    if (!act.result.ok) throw new Error(`${act.result.error.path}`);
    const kept = act.result.result;
    expect(kept.events.map((event) => event.type)).toEqual(["object.settled"]);
    expect(kept.access).toEqual({
      reads: [
        ["thing", "den-mouth"],
        ["thing", "porch-step"],
        ["thing", "subject"],
        ["world", "header"],
      ],
      writes: [
        ["thing", "den-mouth"],
        ["world", "header"],
      ],
    });
    if (size === SIZES[0]) {
      // The act on the yard alone gives what the act on the whole world gives.
      const whole = executeWorldKernel(move, { mode: "test" });
      if (!whole.ok) throw new Error(whole.error.path);
      same({ ...kept }, { ...whole.result, access: kept.access });
      same(live.state, whole.result.state);
      expect(live.fingerprint).toBe(fingerprintOfRows(worldRows(whole.result.state)));
    }

    // Its undo: the same act refused after its rows were written puts them back. The input names
    // the live world by its stand-in, so the whole state is never put together between acts.
    const after = live.current;
    const held = live.fingerprint;
    const refused = settle(base, after, "den-mouth", [3, 3], "refused", "zone");
    const undo = measure(live, () =>
      executeWorldKernel(uncopyable(refused), { mode: "production", live }),
    );
    expect(undo.result).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(live.fingerprint).toBe(held);
    expect(live.current).toBe(after);

    // The look for due work before an act a millisecond later, which finds none and is put back.
    const schedules = base.schedules.map((item) => ({
      ...item,
      dueAt: item.dueAt + 1_000n,
      idempotencyKey: `${item.id}:${item.dueAt + 1_000n}`,
    })) as unknown as WorldKernelInput["schedules"];
    const trial = live.hold();
    const waiting = { template: base, state: live.current, schedules };
    const due = measure(live, () =>
      executeWorldKernel(lookForDueWork(waiting, "due", 1n), { mode: "production", live }),
    );
    trial.undo();
    if (!due.result.ok) throw new Error(due.result.error.path);
    expect(due.result.result.events.map((event) => event.type)).toEqual(["time.advanced"]);
    expect(live.fingerprint).toBe(held);

    // One replayed event, on a world rebuilt from the same rows.
    const again = LiveWorld.fromRows(worldRows(start));
    const settled = kept.events[0]!;
    const replay = measure(again, () => again.replay(settled));
    if (size === SIZES[0]) same(again.state, reduceWorldEvent(start, settled));

    // A look from the yard, after one change to who holds what: the owner changes only that
    // entry of its lookup.
    const given = farId(size / 2) as ObjectId;
    const holder = { kind: "persona", personaId: "keeper" } as Possession["holder"];
    possessions = Object.freeze([...possessions, { objectId: given, holder } as Possession]);
    holders.set(given, holder);
    const look = measure(live, () =>
      countListingSteps(() =>
        lookAsVisitorOnLiveWorld(policy, "zone" as SpaceId, live, holders, "public"),
      ),
    );
    same(
      look.result.result,
      lookAsVisitor(policy, "zone" as SpaceId, live.state, possessions, "public"),
    );

    counted.push({
      act: act.steps,
      undo: undo.steps,
      due: due.steps,
      replay: replay.steps,
      look: { ...look.steps, listing: look.result.steps },
    });
  }
  // Nothing elsewhere is read, hashed, indexed or put together: every size takes these steps.
  const expected = {
    act: {
      reads: 4,
      writes: 2,
      hashed: 2,
      restored: 0,
      lookups: 9,
      updates: 0,
      materialized: 0,
      noted: 2,
      sorted: 3,
    },
    undo: {
      reads: 4,
      writes: 2,
      hashed: 0,
      restored: 2,
      lookups: 9,
      updates: 0,
      materialized: 0,
      noted: 4,
      sorted: 3,
    },
    due: {
      reads: 1,
      writes: 1,
      hashed: 1,
      restored: 0,
      lookups: 1,
      updates: 0,
      materialized: 0,
      noted: 1,
      sorted: 0,
    },
    replay: {
      reads: 4,
      writes: 2,
      hashed: 2,
      restored: 0,
      lookups: 9,
      updates: 0,
      materialized: 0,
      noted: 2,
      sorted: 3,
    },
    look: {
      reads: 4,
      writes: 0,
      hashed: 0,
      restored: 0,
      lookups: 9,
      updates: 0,
      materialized: 0,
      noted: 0,
      sorted: 3,
      listing: { visited: 6, lookups: 24 },
    },
  };
  for (const steps of counted) expect(steps).toEqual(expected);
});

it("putting a thing in another, and a replayed passing of time or change of weather, take the same steps at every size", async () => {
  const base = await containmentFixture();
  const { object } = fixturePayload(base, "bowl");
  const thing = (objectId: string, spaceId: string) => ({
    ...object.spatial,
    objectId,
    archetypeId: object.archetypeId,
    containment: object.containment,
    spaceId,
  });
  const counted: unknown[] = [];
  for (const size of SIZES) {
    const state = createWorldState({
      ...base.partition.state,
      entities: [
        thing("bowl", "fixture-space"),
        thing("cup", "fixture-space"),
        ...Array.from({ length: size - 2 }, (_, index) =>
          thing(farId(index), `far-${index % FAR_SPACES}`),
        ),
      ],
    } as unknown as WorldState);
    const live = LiveWorld.from(state);
    const again = live.fork();
    const world = { ...base, partition: { ...base.partition, state: live.current } };
    const put = containmentInput(world, "containment.put", {
      schemaVersion: 1,
      objectId: "cup",
      containerId: "bowl",
    });
    const act = measure(live, () => executeWorldKernel(put, { mode: "production", live }));
    if (!act.result.ok) throw new Error(act.result.error.path);
    expect(act.result.result.access).toEqual({
      reads: [
        ["thing", "bowl"],
        ["thing", "cup"],
        ["world", "header"],
      ],
      writes: [
        ["thing", "cup"],
        ["world", "header"],
      ],
    });
    // The event it wrote replays on the same place, and the passing of time on the header alone.
    const [event] = act.result.result.events;
    const replay = measure(again, () => again.replay(event!));
    expect(again.stateHash).toBe(live.stateHash);
    const { revision, simulationTime } = again.current;
    const passed = {
      ...event!,
      type: "time.advanced",
      sourceRevision: revision,
      revision: revision + 1n,
      simulationTime: simulationTime + 5n,
      payload: {},
    } as unknown as WorldEvent;
    const time = measure(again, () => again.replay(passed));
    expect(time.result).toEqual({ reads: [["world", "header"]], writes: [["world", "header"]] });
    // So does a change of weather, which names no thing.
    const rained = {
      ...passed,
      type: "weather.changed",
      sourceRevision: revision + 1n,
      revision: revision + 2n,
      payload: { rainIntensity: 2_500 },
    } as unknown as WorldEvent;
    const rain = measure(again, () => again.replay(rained));
    expect(rain.result).toEqual({ reads: [["world", "header"]], writes: [["world", "header"]] });
    if (size === SIZES[0]) {
      const whole = executeWorldKernel(
        { ...put, partition: { ...base.partition, state } },
        { mode: "production" },
      );
      if (!whole.ok) throw new Error(whole.error.path);
      same({ ...act.result.result }, { ...whole.result, access: act.result.result.access });
      same(again.state, reduceWorldEvent(reduceWorldEvent(whole.result.state, passed), rained));
    }
    counted.push({ act: act.steps, replay: replay.steps, time: time.steps, rain: rain.steps });
  }
  expect(counted[0]).toMatchObject({
    act: { reads: 3, writes: 2, materialized: 0 },
    replay: { reads: 3, writes: 2, materialized: 0 },
    time: { reads: 1, writes: 1, lookups: 0, materialized: 0 },
    rain: { reads: 1, writes: 1, hashed: 1, materialized: 0 },
  });
  for (const steps of counted) expect(steps).toEqual(counted[0]);
});

it("a look refused before it runs again on the whole state still reports what it read", async () => {
  const start = await environmentWorld(KINDS_SPEC);
  const live = LiveWorld.from(start.state);
  const look = commandInput({ ...start, state: live.current }, "world.advance", "narrow", {
    targetTime: start.state.simulationTime + 20_000n,
    maxInputs: 64,
    maxEvents: 1,
    lazy: true,
  });
  const refused = executeWorldKernel(look, { mode: "production", live });
  expect(refused).toMatchObject({
    ok: false,
    error: { code: "invalid-input", path: "payload.maxEvents" },
    access: { writes: [] },
  });
  const reads = refused.ok ? [] : (refused.access?.reads ?? []);
  for (const [table, key] of live.rows()) expect(reads).toContainEqual([table, key]);
});

it("acts on a place agree with the whole world over a long random run", async () => {
  const base = await yard();
  const live = LiveWorld.from(worldOf(base.partition.state, 256));
  const movable = live.state.entities.filter((entity) => entity.physics?.movable);
  let seed = 7;
  const next = (bound: number) => {
    seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
    return seed % bound;
  };
  let kept = 0;
  for (let index = 0; index < 60; index += 1) {
    const thing = movable[next(movable.length)]!;
    const at = [next(21) - 10, next(21) - 10] as const;
    // Test mode runs each act on the whole world too and refuses any act on a place that differs.
    const outcome = executeWorldKernel(
      settle(base, live.state, thing.objectId, at, `random-${index}`),
      { mode: "test", live },
    );
    if (outcome.ok) kept += 1;
    else expect(outcome.error.path).not.toBe("options.live.place");
  }
  expect(kept).toBeGreaterThan(40);
  expect(live.fingerprint).toBe(fingerprintOfRows(worldRows(live.state)));
  expect(LiveWorld.from(live.state).fingerprint).toBe(live.fingerprint);
  expect(live.stateHash).toBe(worldStateFingerprint(live.state));
  // The place indexes still find exactly each space's things, with every actor.
  for (const space of [
    "zone",
    ...Array.from({ length: FAR_SPACES }, (_, index) => `far-${index}`),
  ]) {
    const place = live.place({ spaces: [space] })!;
    expect(place.state.entities.map((entity) => entity.objectId)).toEqual(
      live.state.entities
        .filter((entity) => entity.spaceId === space || entity.actor !== undefined)
        .map((entity) => entity.objectId),
    );
    place.release();
  }
});

it("a look for due work reads only what time changes, and finds what the whole world has due", async () => {
  const snack = await utilityWorld(SNACK_SPEC);
  const covered = createWorldState({
    ...snack.state,
    entities: snack.state.entities.map((entity) =>
      entity.shelter ? { ...entity, shelter: { ...entity.shelter, coverRadius: 1_500n } } : entity,
    ),
  } as WorldState);
  const life = await lifeWorld(SURE_SPEC);
  const wet = ecologySample(MIXED_SPEC);
  const pan = { objectId: "water-reserve", capacity: 12, catchment: 0, evaporationPerHour: 3_600 };
  wet.pack.policy.ecology.waterHolders = [pan];
  wet.initialState.ecology.waterHolders = [
    {
      objectId: pan.objectId,
      collectionRemainder: "0",
      evaporationRemainder: "0",
      integratedAt: wet.initialState.simulationTime,
    },
  ];
  // Weather, growth and spoilage; ages and births; and a resident who walks, under a cover too.
  const worlds = {
    // The weather changes its water at every moment, so each look finds something.
    water: await lifeWorldFromSample(wet),
    ecology: await ecologyWorld(MIXED_SPEC),
    lives: { ...life, template: { ...life.template, randomState: life.random } },
    walks: { ...snack, state: covered },
  };
  for (const [name, start] of Object.entries(worlds)) {
    const { archetypeId, pose } = start.state.entities[0]!;
    const far = Array.from({ length: 8 }, (_, index) => ({
      objectId: farId(index),
      archetypeId,
      pose,
      spaceId: "far-0",
    }));
    const live = LiveWorld.from(
      createWorldState({
        ...start.state,
        entities: [...start.state.entities, ...far],
      } as unknown as WorldState),
    );
    // The events each look keeps, replayed one by one on a world of their own.
    const again = live.fork();
    let { schedules } = start;
    let { randomState } = start.template;
    const looks = { nothing: 0, something: 0, walking: 0, indexed: 0 };
    while (live.current.simulationTime < 14_000n) {
      const world = {
        template: { ...start.template, randomState },
        state: live.current,
        schedules,
      };
      const walking = [...live.rows()].some(
        ([table, , value]) =>
          table === "thing" &&
          (value as { movement?: { status: string } }).movement?.status === "active",
      );
      // Test mode runs each look on the whole world too, and refuses one that differs.
      const look = executeWorldKernel(
        lookForDueWork(world, `${name}-${world.state.simulationTime}`, 70n),
        { mode: "test", live },
      );
      if (!look.ok) throw new Error(`${name} ${world.state.simulationTime}: ${look.error.path}`);
      const { place, access } = look.result;
      // Whatever it finds due, it stays on a place and reads nothing far away.
      expect(place).toBeDefined();
      expect(access!.reads.filter(([, key]) => key.startsWith("far-"))).toEqual([]);
      const quiet = look.result.events.every((event) => event.type === "time.advanced");
      looks[quiet ? "nothing" : "something"] += 1;
      const actors = world.schedules.map((item) => (item.payload as { objectId: string }).objectId);
      if (
        (name === "lives" || (name === "walks" && quiet && world.state.simulationTime > 0n)) &&
        look.result.schedules === world.schedules
      ) {
        looks.indexed++;
        expect(look.result.scheduleMutations).toEqual([]);
        expect(world.schedules.every((item) => item.dueAt > look.result.state.simulationTime)).toBe(
          true,
        );
        expect(access!.reads, `${name} at ${world.state.simulationTime}`).toEqual([
          ["world", "header"],
        ]);
      } else for (const id of actors) expect(access!.reads).toContainEqual(["thing", id]);
      if (quiet && walking) looks.walking += 1;
      for (const event of look.result.events) {
        const { materialized } = again.steps();
        again.replay(event);
        expect(again.steps().materialized, event.type).toBe(materialized);
      }
      expect(again.stateHash).toBe(live.stateHash);
      ({ schedules, updatedRandomState: randomState } = look.result);
    }
    if (name === "water") expect(looks.nothing).toBe(0);
    else expect(looks.nothing, name).toBeGreaterThan(10);
    expect(looks.something, name).toBeGreaterThan(5);
    if (name === "lives" || name === "walks") expect(looks.indexed).toBeGreaterThan(0);
    if (name === "walks") expect(looks.walking).toBeGreaterThan(10);
    expect(live.fingerprint).toBe(fingerprintOfRows(worldRows(live.state)));
  }
});

it("an act on a place checks the whole decision queue, with its resident in another space", async () => {
  const base = await yard();
  const away = createWorldState({
    ...base.partition.state,
    entities: base.partition.state.entities.map((entity) =>
      entity.objectId === "subject" ? { ...entity, spaceId: "far-0" } : entity,
    ),
  } as WorldState);
  const live = LiveWorld.from(worldOf(away, 128));
  const move = settle(base, live.state, "den-mouth", [-10, 4], "away");
  // Without the resident's decision the queue is refused, on the whole state and on the place.
  const missing = {
    ...move,
    schedules: move.schedules.filter(
      (item) => (item.payload as { objectId?: string }).objectId !== "subject",
    ),
  };
  expect(executeWorldKernel(missing, { mode: "production" })).toMatchObject({
    ok: false,
    error: { path: "schedules" },
  });
  const named = { ...missing, partition: { ...missing.partition, state: live.current } };
  expect(executeWorldKernel(named, { mode: "production", live })).toMatchObject({
    ok: false,
    error: { path: "schedules" },
  });
  // With it, the act runs on its place, which holds the resident too, and reports reading it.
  const kept = executeWorldKernel(move, { mode: "production", live });
  if (!kept.ok) throw new Error(kept.error.path);
  expect(kept.result.access?.reads).toContainEqual(["thing", "subject"]);
  expect(live.steps().materialized).toBe(0);
});

it("a place is staged once", async () => {
  const base = await yard();
  const live = LiveWorld.from(worldOf(base.partition.state, 128));
  const held = live.fingerprint;
  const place = live.place({ things: ["den-mouth"] });
  const staged = place.stage(place.state);
  expect(() => place.stage(place.state)).toThrow("a place is staged once");
  staged.rollback();
  expect(live.fingerprint).toBe(held);
});

it("a collection a policy orders keeps its order on a place", async () => {
  const state = (await ecologyWorld(BATCH_SPEC)).state;
  const order = state.ecology!.perishables.map((entry) => entry.objectId);
  expect(order).not.toEqual([...order].sort());
  const live = LiveWorld.from(state);
  const place = live.place({ things: [order[0]!] });
  expect(place.whole).toBeUndefined();
  const held = place.state.ecology!.perishables.map((entry) => entry.objectId);
  expect(held.length).toBeGreaterThan(0);
  expect(held).toEqual(order.filter((id) => held.includes(id)));
  place.release();
});

/**
 * A movable stone added in a space of its own, and a visitor's move of it there, one step along x.
 * `hutThere` adds a shelter in that space where the move ends, so the stone comes under it, and
 * moves the world's person, if it has one, there too, further along x (`lodgerAt`). `moving` makes the visitor's
 * move of any thing there to the given coordinates.
 */
function elsewhereMove(world: EnvironmentWorld, hutThere = false) {
  const plain = (entity: WorldState["entities"][number]) => entity.actor === undefined;
  const {
    resource: _resource,
    shelter: _shelter,
    locationId: _location,
    ...sample
  } = world.state.entities.find((entity) => plain(entity) && entity.resource === undefined) ??
  world.state.entities.find(plain)!;
  const stone = {
    ...sample,
    objectId: "stone",
    spaceId: "elsewhere",
    physics: { movable: true, mass: 320, material: "granite", shape: "sphere", breakable: false },
  };
  const [x, y] = stone.pose.coordinates;
  const shelter = world.state.entities.find((entity) => entity.shelter !== undefined);
  const person = world.state.entities.find((entity) => entity.actor !== undefined);
  // Far enough along x that the hut, where it starts, does not cover the lodger.
  const lodgerOffset = 2n * (shelter?.shelter?.coverRadius ?? 0n) + 2n;
  const hut =
    hutThere && shelter !== undefined
      ? [
          {
            ...shelter,
            objectId: "hut",
            spaceId: "elsewhere",
            physics: { ...stone.physics, mass: 900, material: "wood", shape: "box" },
            pose: { ...shelter.pose, coordinates: [x! + 1n, y!] },
          },
        ]
      : [];
  // The world's person, when it has one, stands there too, in no shelter.
  const placed = (entity: WorldState["entities"][number]) => {
    if (!hutThere || entity !== person) return entity;
    const { locationId: _held, ...rest } = entity;
    return {
      ...rest,
      spaceId: "elsewhere",
      pose: { ...stone.pose, coordinates: [x! + 1n + lodgerOffset, y!] },
    };
  };
  const state = createWorldState({
    ...world.state,
    entities: [...world.state.entities.map(placed), stone, ...hut],
  } as WorldState);
  const attribution = decodeAttributionEnvelope({
    ...world.template.attribution,
    principalId: "visitor",
    effectiveActorId: "visitor",
  });
  const { authorityDecisionId: _decision, ...intent } = attribution;
  const moving = (from: WorldState, objectId: string, [toX, toY]: readonly bigint[]) => {
    const input = containmentInput(
      {
        ...world.template,
        attribution,
        authorizedSpaceId: "elsewhere" as SpaceId,
        partition: { ...world.template.partition, revision: from.revision, state: from },
        simulationTime: from.simulationTime,
      },
      "object.move_within_space",
      {
        schemaVersion: 1,
        objectId,
        pose: {
          frameId: stone.pose.frameId,
          frameVersion: stone.pose.frameVersion,
          coordinates: [String(toX!), String(toY!)],
        },
      },
      `${objectId}-${String(from.revision)}`,
    );
    if (input.input.kind !== "command") throw new Error("command required");
    return {
      ...input,
      input: { ...input.input, command: { ...input.input.command, attribution: intent } },
    };
  };
  return {
    state,
    move: moving(state, "stone", [x! + 1n, y!]),
    moving,
    at: [x!, y!] as const,
    lodgerAt: [x! + 1n + lodgerOffset, y!] as const,
    person: person?.objectId,
  };
}

/** `move` naming `live`'s state, for an act on that live world. */
const naming = <T extends { readonly partition: object }>(move: T, live: LiveWorld): T => ({
  ...move,
  partition: { ...move.partition, state: live.current },
});

it("a pack that declares ecology runs an act elsewhere on its place, checking only the place's records", async () => {
  const world = await ecologyWorld(CEDAR_SPEC);
  const { state, move } = elsewhereMove(world);
  const live = LiveWorld.from(state);
  const whole = executeWorldKernel(move, { mode: "production" });
  if (!whole.ok) throw new Error(`${whole.error.path}`);
  const declared = world.template.pack.pack.policy.ecology!;
  expect(declared.plants.length + declared.perishables.length).toBeGreaterThan(0);
  const onLive = executeWorldKernel(naming(move, live), { mode: "production", live });
  if (!onLive.ok) throw new Error(`${onLive.error.path}`);
  expect(live.steps().materialized).toBe(0);
  const { access, ...kept } = onLive.result;
  same(kept, whole.result);
  // Test mode runs the act on the whole state too and refuses it if the two differ.
  const checked = LiveWorld.from(state);
  expect(executeWorldKernel(naming(move, checked), { mode: "test", live: checked })).toMatchObject({
    ok: true,
  });
  // It ran on its place: the only ecology rows read are those of the place's own things, and no
  // declared plant, perishable or water holder elsewhere is read.
  const ecologyTables = ["plant", "perishable", "water"];
  const things = access!.reads.filter(([table]) => table === "thing").map(([, key]) => key);
  const records = access!.reads.filter(([table]) => ecologyTables.includes(table));
  expect(records.length).toBeGreaterThan(0);
  expect(records.filter(([, key]) => !things.includes(key))).toEqual([]);
  const elsewhere = [...declared.plants, ...declared.perishables, ...(declared.waterHolders ?? [])];
  expect(elsewhere.filter((item) => things.includes(item.objectId))).toEqual([]);
});

it("a move under a shelter on its place settles only what it moved, with the declared plants elsewhere", async () => {
  const world = await ecologyWorld({ ...CEDAR_SPEC, actors: [["forager", null]] });
  const { state, move, moving, at, lodgerAt, person } = elsewhereMove(world, true);
  const whole = executeWorldKernel(move, { mode: "production" });
  if (!whole.ok) throw new Error(`${whole.error.path}`);
  // The stone came under the hut: its occupancy changed, so the act settled what moved.
  expect(
    whole.result.events.some(
      (event) =>
        event.type === "location.changed" &&
        (event.payload as { objectId: string; locationId: string | null }).locationId === "hut",
    ),
  ).toBe(true);
  const live = LiveWorld.from(state);
  const onLive = executeWorldKernel(naming(move, live), { mode: "production", live });
  if (!onLive.ok) throw new Error(`${onLive.error.path}`);
  expect(live.steps().materialized).toBe(0);
  const { access, ...kept } = onLive.result;
  same(kept, whole.result);
  // No declared plant, all of them in another space, was read.
  const things = access!.reads.filter(([table]) => table === "thing").map(([, key]) => key);
  const plants = world.template.pack.pack.policy.ecology!.plants;
  expect(plants.filter((plant) => things.includes(plant.objectId))).toEqual([]);

  // The hut itself then moves, on the same live world, and comes to have someone inside. A shelter
  // with an occupant cannot move (\`planSettlement\` refuses it), so the stone first moves back out.
  let before = whole.result.state;
  const acts = [
    ["stone", at],
    ["hut", lodgerAt],
  ] as const;
  for (const [objectId, to] of acts) {
    const next = moving(before, objectId, to);
    const wholeNext = executeWorldKernel(next, { mode: "production" });
    if (!wholeNext.ok) throw new Error(`${objectId}: ${wholeNext.error.path}`);
    const was = live.steps().materialized;
    const liveNext = executeWorldKernel(naming(next, live), { mode: "production", live });
    if (!liveNext.ok) throw new Error(`${objectId}: ${liveNext.error.path}`);
    // The act put no whole state together; comparing its result below does.
    expect(live.steps().materialized).toBe(was);
    const { access: read, ...keptNext } = liveNext.result;
    same(keptNext, wholeNext.result);
    const touched = read!.reads.filter(([table]) => table === "thing").map(([, key]) => key);
    expect(plants.filter((plant) => touched.includes(plant.objectId))).toEqual([]);
    before = wholeNext.result.state;
  }
  // The person, with needs, is under the hut now.
  const lodger = before.entities.find((entity) => entity.objectId === person);
  expect(lodger?.actor).toBeDefined();
  expect(lodger?.locationId).toBe("hut");
});

it("an unrelated move reads no ecology declaration, from the first act on, with 1 or 64 cedars elsewhere", async () => {
  const reads: number[] = [];
  // With `hut`, the move ends under a shelter, so the act settles what it moved.
  for (const [hut, cedars] of [
    [false, 1],
    [false, 64],
    [true, 1],
    [true, 64],
  ] as const) {
    // A sheltered cedar, so the world has a shelter to copy for the hut.
    const cedar = CEDAR_SPEC.plants[1]!;
    const world = await ecologyWorld({
      ...CEDAR_SPEC,
      plants: Array.from({ length: cedars }, (_, index) => ({
        ...cedar,
        objectId: `cedar-${String(index).padStart(2, "0")}`,
      })),
    });
    const { state, move } = elsewhereMove(world, hut);
    // Each read of a declared list's item is counted.
    let read = 0;
    const counted = <T extends readonly unknown[]>(items: T): T =>
      new Proxy(items, {
        get(target, key, receiver) {
          if (typeof key === "string" && /^\d+$/u.test(key)) read += 1;
          return Reflect.get(target, key, receiver);
        },
      });
    const pack = move.pack.pack;
    const ecology = pack.policy.ecology!;
    const watched = {
      ...pack,
      policy: {
        ...pack.policy,
        ecology: {
          ...ecology,
          plants: counted(ecology.plants),
          perishables: counted(ecology.perishables),
          ...(ecology.waterHolders === undefined
            ? {}
            : { waterHolders: counted(ecology.waterHolders) }),
        },
      },
    };
    // The world is opened as on a restart: every check runs whole, and the policy is prepared.
    const live = openLiveWorld(state, watched, world.schedules as readonly unknown[]);
    read = 0;
    const outcome = executeWorldKernel(
      { ...naming(move, live), pack: { ...move.pack, pack: watched } },
      { mode: "production", live },
    );
    if (!outcome.ok) throw new Error(`${outcome.error.path}`);
    expect(live.steps().materialized).toBe(0);
    if (hut)
      expect(
        outcome.result.events.some(
          (event) =>
            event.type === "location.changed" &&
            (event.payload as { locationId: string | null }).locationId === "hut",
        ),
      ).toBe(true);
    reads.push(read);
  }
  expect(reads).toEqual([0, 0, 0, 0]);
});

it("an act on a place reads the things the scripted record names, and agrees with the whole kernel", async () => {
  const world = await utilityWorld({ ...SCRIPTED_SPEC, perishables: [["far-bin", 100_000, 0]] });
  expect(world.state.scriptedCognition?.entries.length).toBeGreaterThan(0);
  const { state, move } = elsewhereMove(world);
  const whole = executeWorldKernel(move, { mode: "production" });
  if (!whole.ok) throw new Error(`${whole.error.path}`);
  const live = openLiveWorld(state, move.pack.pack, world.schedules as readonly unknown[]);
  const onLive = executeWorldKernel(naming(move, live), { mode: "production", live });
  if (!onLive.ok) throw new Error(`${onLive.error.path}`);
  expect(live.steps().materialized).toBe(0);
  const { access: _access, ...kept } = onLive.result;
  same(kept, whole.result);
  // The running state hash leaves the private record out, as the hash from scratch does.
  expect(live.stateHash).toBe(worldStateFingerprint(whole.result.state));
  expect(live.stateHash).not.toBe(live.fingerprint);
});

it("an unrelated move takes the same steps with 128 and 50,000 records a policy orders elsewhere", async () => {
  const base = await yard();
  const counted: LiveWorldSteps[] = [];
  // The header row each act writes and hashes, by its size: the same with any number of records.
  const headers: number[] = [];
  const world = worldOf(base.partition.state, 128);
  const far = world.entities.map((entity) => entity.objectId).filter((id) => id.startsWith("far-"));
  for (const records of [128, 50_000]) {
    // Asset bindings on far things, listed newest first: an order kept as given, not key order.
    const order = Array.from(
      { length: records },
      (_, index) => `binding-${String(records - index).padStart(5, "0")}`,
    );
    const live = LiveWorld.from(
      createWorldState({
        ...world,
        assetBindings: order.map((bindingId, index) => ({
          bindingId,
          subjectId: far[index % far.length]!,
          assetId: "asset",
        })),
      } as WorldState),
    );
    const move = settle(base, live.state, "den-mouth", [-10, 4], "settle");
    const act = measure(live, () => executeWorldKernel(move, { mode: "production", live }));
    if (!act.result.ok) throw new Error(`${act.result.error.path}`);
    expect(act.result.result.access?.writes).toEqual([
      ["thing", "den-mouth"],
      ["world", "header"],
    ]);
    counted.push(act.steps);
    const header = [...live.rows()].find(([table]) => table === "world")!;
    headers.push(canonicalSerialize(header[2]).length);
    // The order is kept in a rank row per record, and the whole state still has it.
    expect([...live.rows()].filter(([table]) => table === "asset-binding-rank")).toHaveLength(
      records,
    );
    expect(live.state.assetBindings!.map((binding) => binding.bindingId)).toEqual(order);
  }
  expect(counted[1]).toEqual(counted[0]);
  expect(counted[0]).toMatchObject({ hashed: 2, materialized: 0 });
  expect(headers[1]).toBe(headers[0]);
});

it("a rollback whose observer always throws still puts every row back, and the live world then refuses", async () => {
  // The two-row case on the store: each write throws after placing its row, and so does the rollback.
  let failing = false;
  const fail = (): void => {
    if (failing) throw new Error("observer");
  };
  const store = RowStore.from(
    [
      ["t", "a", 1],
      ["t", "b", 2],
    ],
    fail,
  );
  const held = store.fingerprint;
  const transaction = store.begin();
  failing = true;
  expect(() => transaction.write("t", "a", 10)).toThrow("observer");
  expect(() => transaction.write("t", "b", 20)).toThrow("observer");
  expect(() => transaction.rollback()).toThrow("observer");
  failing = false;
  expect(store.fingerprint).toBe(held);
  expect([...store.rows()]).toEqual([
    ["t", "a", 1],
    ["t", "b", 2],
  ]);
  expect(() => store.begin()).toThrow("rebuild from the rows");

  // A live world whose rollback threw refuses the next act; its rows rebuild a working one.
  const base = await yard();
  failing = false;
  const live = LiveWorld.from(worldOf(base.partition.state, 128), fail);
  const before = live.fingerprint;
  const move = settle(base, live.state, "den-mouth", [-10, 4], "settle");
  failing = true;
  expect(executeWorldKernel(move, { mode: "production", live })).toMatchObject({ ok: false });
  failing = false;
  expect(live.fingerprint).toBe(before);
  expect(executeWorldKernel(move, { mode: "production", live })).toMatchObject({
    ok: false,
    error: { path: "options.live" },
  });
  const rebuilt = LiveWorld.fromRows(live.rows());
  expect(rebuilt.fingerprint).toBe(before);
  const again = executeWorldKernel(settle(base, rebuilt.state, "den-mouth", [-10, 4], "settle"), {
    mode: "production",
    live: rebuilt,
  });
  expect(again.ok).toBe(true);
});

it("an act whose staging fails and is rolled back still reports what it read and wrote", async () => {
  // The measurement observer throws once, on the header write; the rollback then puts both rows back.
  const base = await yard();
  let throwOnHeader = false;
  const live = LiveWorld.from(worldOf(base.partition.state, 128), (table) => {
    if (throwOnHeader && table === "world") {
      throwOnHeader = false;
      throw new Error("observer");
    }
  });
  const before = live.fingerprint;
  const move = settle(base, live.state, "den-mouth", [-10, 4], "settle");
  throwOnHeader = true;
  const refused = executeWorldKernel(move, { mode: "production", live });
  expect(refused).toMatchObject({ ok: false, error: { path: "options.live" } });
  const access = (refused as { access?: { reads: unknown[]; writes: unknown[] } }).access;
  expect(access?.reads.length).toBeGreaterThan(0);
  expect(access?.writes).toContainEqual(["world", "header"]);
  expect(access!.writes.length).toBeGreaterThan(1);
  expect(live.fingerprint).toBe(before);
  // The rollback finished, so the live world takes the act again.
  expect(executeWorldKernel(move, { mode: "production", live }).ok).toBe(true);
});

it("a live world gives an earlier version, puts acts back, moves its clock and forks", async () => {
  const base = await yard();
  const live = openLiveWorld(worldOf(base.partition.state, 1_803), base.pack.pack);
  const born = live.version();
  const { stateHash } = live;
  const move = (world: LiveWorld, act: number) => {
    const input = settle(base, world.current, "den-mouth", [act % 9, 1], `act-${act}`, "zone");
    const outcome = executeWorldKernel(input, { mode: "production", live: world });
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
    return outcome.result;
  };
  const hold = live.hold();
  // Six hundred acts on different things in other places, with nobody reading the whole state between
  // them: the last does the work of the first, and notes no more for the versions before it.
  const [first, ...later] = Array.from({ length: 600 }, (_, act) => {
    const thing = act * 3;
    const slot = Math.floor(act / FAR_SPACES);
    const at = [1 + (slot % 9), 1 + Math.floor(slot / 9)] as const;
    const space = `far-${thing % FAR_SPACES}`;
    const input = settle(base, live.current, farId(thing), at, `far-act-${act}`, space);
    const { result, steps } = measure(live, () =>
      executeWorldKernel(input, { mode: "production", live }),
    );
    expect(result.ok).toBe(true);
    return steps;
  });
  expect(first).toMatchObject({ materialized: 0, noted: 2, writes: 2 });
  for (const steps of later) expect(steps).toEqual(first);
  expect(hold.changes()).toHaveLength(601);
  const moved = live.version();
  expect(worldStateFingerprint(live.state)).toBe(live.stateHash);

  const fork = live.fork();
  live.moveClock((live.current.simulationTime + 5n) as typeof live.current.simulationTime);
  // The place an act ran on can be read from its result, which no copy of the result holds.
  const result = move(fork, 7);
  expect(result.place!.entities.map(({ objectId }) => objectId)).toContain("den-mouth");
  expect(result.place!.entities.length).toBeLessThan(10);
  expect(Object.keys(result)).not.toContain("place");
  expect(live.current.simulationTime).toBe(fork.current.simulationTime + 5n);
  expect(live.state.revision).toBe(fork.current.revision - 1n);
  // One thing of an earlier version is read alone, before and after the world moves back past it.
  const was = thingsOf(born)(farId(0));
  const now = thingsOf(moved)(farId(0));
  expect(now).toEqual(live.thing(farId(0)));
  expect(now).not.toEqual(was);
  hold.undo();
  expect(thingsOf(moved)(farId(0))).toEqual(now);
  expect(live.thing(farId(0))).toEqual(was);
  expect(live.stateHash).toBe(stateHash);
  same(live.state, born.state());
  expect(moved.state().revision).toBe(born.state().revision + 600n);
  expect(() => live.moveClock(-1n as never)).toThrow("never moves back");
  // A hold closed before the one inside it restores nothing, so the world stays where its rows are.
  const outer = live.hold();
  const inner = live.hold();
  const start = live.current.simulationTime;
  live.moveClock((start + 2n) as typeof start);
  expect(() => outer.undo()).toThrow("innermost first");
  expect(live.current.simulationTime).toBe(start + 2n);
  expect(worldStateFingerprint(live.state)).toBe(live.stateHash);
  inner.undo();
  outer.undo();
  expect(live.current.simulationTime).toBe(start);
  expect(worldStateFingerprint(fork.state)).toBe(fork.stateHash);
  move(live, 1);
  expect(worldStateFingerprint(live.state)).toBe(live.stateHash);
});

it("refuses a conception whose child's id is a distant thing's, as the whole world does", async () => {
  const life = await lifeWorld(SURE_SPEC);
  const opened = (childId?: string) => {
    const { archetypeId, pose } = life.state.entities[0]!;
    const far = { objectId: childId ?? "far-thing", archetypeId, pose, spaceId: "far-0" };
    const live = LiveWorld.from(
      createWorldState({
        ...life.state,
        entities: [...life.state.entities, far],
      } as unknown as WorldState),
    );
    const template = { ...life.template, randomState: life.random };
    const world = { template, state: live.current, schedules: life.schedules };
    return (mode: "production" | "test") =>
      executeWorldKernel(lookForDueWork(world, "conceives", 1_000n), { mode, live });
  };
  const born = opened()("production");
  if (!born.ok) throw new Error(born.error.path);
  const conceived = born.result.events.find(({ type }) => type === "lifecycle.conceived");
  const { childId } = conceived!.payload as unknown as { childId: string };
  const taken = opened(childId);
  // Test mode runs the act on the whole world too, and says so if the two differ.
  const refused = taken("test");
  expect(refused.ok || refused.error.path).not.toBe("options.live.place");
  expect([refused.ok, taken("production").ok]).toEqual([false, false]);
});
