import { decodeAttributionEnvelope, type SpaceId } from "@clockgrove/contracts";
import {
  createWorldState,
  parseSpatialRegion,
  reduceWorldEvent,
  type WorldState,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import {
  canonicalSerialize,
  countListingSteps,
  executeWorldKernel,
  fingerprintOfRows,
  LiveWorld,
  type LiveWorldSteps,
  lookAsVisitor,
  lookAsVisitorOnLiveWorld,
  type VisitorMap,
  type WorldKernelInput,
  worldRows,
} from "../src/index.js";
import { containmentFixture, containmentInput } from "./containment.scenario.js";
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
    objectId: `far-${String(index).padStart(5, "0")}`,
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
): ReturnType<typeof containmentInput> {
  const spaceId = state.entities.find((entity) => entity.objectId === objectId)!.spaceId;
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

const label = (id: string) => ({ id, name: id, description: id });
const policy = {
  entrySpaceId: "zone",
  spaces: [
    { ...label("zone"), exits: [] },
    ...Array.from({ length: FAR_SPACES }, (_, index) => ({ ...label(`far-${index}`), exits: [] })),
  ],
  entities: [label("den-mouth"), label("porch-step"), label("far-00000")],
} as unknown as VisitorMap;

function delta(before: LiveWorldSteps, after: LiveWorldSteps): LiveWorldSteps {
  return Object.fromEntries(
    Object.entries(after).map(([name, count]) => [
      name,
      count - before[name as keyof LiveWorldSteps],
    ]),
  ) as unknown as LiveWorldSteps;
}

function measure<T>(live: LiveWorld, run: () => T): { result: T; steps: LiveWorldSteps } {
  const before = live.steps();
  const result = run();
  return { result, steps: delta(before, live.steps()) };
}

it("an act, its undo, one replayed event and a look take the same steps at 128, 1,280, 12,800 and 50,000 things", async () => {
  const base = await yard();
  const counted: unknown[] = [];
  // The look's own index of the pack's spaces and items is built once, before any is counted.
  lookAsVisitor(policy, "zone" as SpaceId, base.partition.state);
  for (const size of SIZES) {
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

    // Its undo: the same act refused after its rows were written puts them back.
    const after = live.state;
    const held = live.fingerprint;
    const refused = settle(base, after, "den-mouth", [3, 3], "refused");
    const undo = measure(live, () =>
      executeWorldKernel(uncopyable(refused), { mode: "production", live }),
    );
    expect(undo.result).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect(live.fingerprint).toBe(held);
    expect(live.state).toBe(after);

    // One replayed event, on a world rebuilt from the same rows.
    const again = LiveWorld.fromRows(worldRows(start));
    const settled = kept.events[0]!;
    const replay = measure(again, () => again.replay(settled));
    if (size === SIZES[0]) same(again.state, reduceWorldEvent(start, settled));

    // A look from the yard.
    const look = measure(live, () =>
      countListingSteps(() => lookAsVisitorOnLiveWorld(policy, "zone" as SpaceId, live)),
    );
    same(look.result.result, lookAsVisitor(policy, "zone" as SpaceId, live.state));

    counted.push({
      act: act.steps,
      undo: undo.steps,
      replay: replay.steps,
      look: { ...look.steps, listing: look.result.steps },
    });
  }
  // Nothing elsewhere is read, hashed, indexed or put together: every size takes these steps.
  const expected = {
    act: { reads: 4, writes: 2, hashed: 2, restored: 0, lookups: 7, updates: 0, materialized: 0 },
    undo: { reads: 4, writes: 2, hashed: 2, restored: 2, lookups: 7, updates: 0, materialized: 0 },
    replay: {
      reads: 4,
      writes: 2,
      hashed: 2,
      restored: 0,
      lookups: 7,
      updates: 0,
      materialized: 0,
    },
    look: {
      reads: 4,
      writes: 0,
      hashed: 0,
      restored: 0,
      lookups: 7,
      updates: 0,
      materialized: 0,
      listing: { visited: 3, lookups: 14 },
    },
  };
  for (const steps of counted) expect(steps).toEqual(expected);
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
  // The place indexes still find exactly each space's things.
  for (const space of [
    "zone",
    ...Array.from({ length: FAR_SPACES }, (_, index) => `far-${index}`),
  ]) {
    const place = live.place({ spaces: [space] })!;
    expect(place.state.entities.map((entity) => entity.objectId)).toEqual(
      live.state.entities
        .filter((entity) => entity.spaceId === space)
        .map((entity) => entity.objectId),
    );
    place.release();
  }
});
