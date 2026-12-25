// test-tier: 0
// test-seconds: 0.1
// test-claim: A world round-trips through rows, and an act on the live world writes only the rows
//   it changed, reports its access and is undone when refused

import type { SimTimeMs } from "@clockgrove/contracts";
import { createWorldState, type WorldState } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { CheckRegistry, CommandRegistry } from "../src/execute/registry.js";
import {
  canonicalSerialize,
  createKernel,
  executeWorldKernel,
  fingerprintOfRows,
  LiveWorld,
  RowStore,
  RowStoreError,
  type WorldKernelInput,
  worldRows,
  worldStateFromRows,
  writeWorldRows,
} from "../src/index.js";
import { EventRegistry, ReducerRegistry } from "../src/reducers/registry.js";
import { containmentFixture, containmentInput, fixturePayload } from "./containment.scenario.js";
import { BATCH_SPEC, ecologyWorld } from "./ecology.scenario.js";
import { lifeWorld, SURE_SPEC } from "./lifecycle.scenario.js";
import { scenarioInput, scenarios } from "./weather-needs.scenario.js";

const same = (left: unknown, right: unknown) =>
  expect(canonicalSerialize(left)).toBe(canonicalSerialize(right));

it("keeps a world in rows: the same state back, only changed rows written, a refused act undone", async () => {
  // A state becomes one header row and a row per thing and per-thing record, and comes back whole.
  const weather = (await scenarioInput(scenarios.weather)).partition.state;
  const life = (await lifeWorld(SURE_SPEC)).state;
  for (const state of [weather, life]) {
    const rows = [...worldRows(state)];
    expect(rows.filter(([table]) => table === "thing")).toHaveLength(state.entities.length);
    same(worldStateFromRows(rows), state);
    expect(LiveWorld.from(state).fingerprint).toBe(fingerprintOfRows(rows));
  }
  expect([...worldRows(life)].some(([table]) => table === "lifecycle")).toBe(true);

  // An act on the live world starts from it, writes only the rows it changed and moves it on.
  const base = await containmentFixture();
  const live = LiveWorld.from(base.partition.state);
  let world: WorldKernelInput = { ...base, partition: { ...base.partition, state: live.state } };
  for (const objectId of ["bowl", "cup"]) {
    const input = containmentInput(
      world,
      "object.create",
      fixturePayload(world, objectId),
      objectId,
    );
    const pure = executeWorldKernel(input, { mode: "test" });
    const kept = executeWorldKernel(input, { mode: "test", live });
    if (!kept.ok || !pure.ok) throw new Error("object.create was refused");
    same(kept.result.events, pure.result.events);
    same(kept.result.state, pure.result.state);
    expect(live.state).toBe(kept.result.state);
    expect(kept.result.access?.writes).toEqual([
      ["thing", objectId],
      ["world", "header"],
    ]);
    // Making a thing runs on the whole state, so it read every row, and looked for the new one.
    const every = [...live.rows()].map(([table, key]) => [table, key]);
    expect(kept.result.access?.reads).toEqual(every);
    expect(live.fingerprint).toBe(fingerprintOfRows(worldRows(live.state)));
    world = {
      ...world,
      partition: { ...world.partition, revision: live.state.revision, state: live.state },
      simulationTime: live.state.simulationTime,
    };
  }

  // The live world must be the input's very state, and a refused act leaves it as it was.
  const held = live.fingerprint;
  const stale = containmentInput(base, "object.create", fixturePayload(base, "jug"), "jug");
  expect(executeWorldKernel(stale, { mode: "test", live })).toMatchObject({
    ok: false,
    error: { code: "invalid-input", path: "partition.state" },
  });
  // A result that cannot be built after the rows were written (a random stream that passes
  // validation but cannot be copied) is refused with every row put back.
  const jug = containmentInput(world, "object.create", fixturePayload(world, "jug"), "jug");
  const [name, stream] = Object.entries(jug.randomState)[0]!;
  const odd = {
    ...jug,
    randomState: {
      ...jug.randomState,
      [`${name}-odd`]: { ...stream, name: `${name}-odd`, state: { length: 1 } },
    },
  } as unknown as WorldKernelInput;
  expect(executeWorldKernel(odd, { mode: "test", live })).toMatchObject({
    ok: false,
    error: { code: "invalid-input" },
  });
  expect(live.state).toBe(world.partition.state);
  expect(live.fingerprint).toBe(held);
  const twice = containmentInput(world, "object.create", fixturePayload(world, "bowl"), "again");
  expect(executeWorldKernel(twice, { mode: "test", live }).ok).toBe(false);
  expect(live.fingerprint).toBe(held);

  // An act refused after its rows were written puts every row back.
  const kernel = nudgeKernel();
  const steps = live.steps();
  const refused = kernel.execute(nudge(live.state, true), { mode: "test", live });
  expect(refused).toMatchObject({ ok: false, error: { code: "invariant-violated" } });
  // The refusal reports the rows the act read, all of them for an act on the whole state, and those
  // it wrote before they were put back.
  expect(refused.ok ? undefined : refused.access).toEqual({
    reads: [...live.rows()].map(([table, key]) => [table, key]),
    writes: [
      ["thing", "bowl"],
      ["world", "header"],
    ],
  });
  expect(live.steps().restored - steps.restored).toBe(2);
  expect(live.fingerprint).toBe(held);
  expect(live.state).toBe(world.partition.state);
  const accepted = kernel.execute(nudge(live.state, false), { mode: "test", live });
  if (!accepted.ok) throw new Error(accepted.error.code);
  expect(accepted.result.access?.writes).toEqual([
    ["thing", "bowl"],
    ["world", "header"],
  ]);
  expect(live.fingerprint).toBe(fingerprintOfRows(worldRows(live.state)));
  same(LiveWorld.fromRows(live.rows()).state, live.state);
});

it("keeps each per-thing record in its own row, in any order a policy sets", async () => {
  // Perishables in policy order (full-bowl before empty-bowl) still get a row each.
  const ecology = (await ecologyWorld(BATCH_SPEC)).state;
  const perishables = ecology.ecology!.perishables;
  expect(perishables.length).toBeGreaterThan(1);
  const rows = [...worldRows(ecology)];
  expect(rows.filter(([table]) => table === "perishable")).toHaveLength(perishables.length);
  same(worldStateFromRows(rows), ecology);
  const header = rows.find(([table]) => table === "world")![2] as {
    state: { ecology: Record<string, unknown> };
  };
  expect(header.state.ecology.perishables).toBeUndefined();

  // A carried record is a row keyed by its holder and channel; only a changed one is written.
  const [first, second] = ecology.entities.map(({ objectId }) => objectId);
  const carried = [
    { objectId: first!, channel: "mud", amount: 3 },
    { objectId: second!, channel: "mud", amount: 1 },
  ];
  const muddy = { ...ecology, surfaces: { zones: [], carried } } as unknown as WorldState;
  const muddyRows = [...worldRows(muddy)];
  expect(muddyRows.filter(([table]) => table === "surface-carried").map(([, key]) => key)).toEqual([
    JSON.stringify([first, "mud"]),
    JSON.stringify([second, "mud"]),
  ]);
  const store = RowStore.from(muddyRows);
  const transaction = store.begin();
  const wiped = {
    ...muddy,
    surfaces: { zones: [], carried: [carried[0], { ...carried[1]!, amount: 0 }] },
  } as unknown as WorldState;
  writeWorldRows(transaction, muddy, wiped);
  expect(transaction.commit().writes).toEqual([
    ["surface-carried", JSON.stringify([second, "mud"])],
  ]);

  // A channel holding NUL still keys exactly: one row per record, and the state round-trips.
  const nul = [
    { objectId: first!, channel: "mud", amount: 3 },
    { objectId: first!, channel: "mud\0x", amount: 2 },
    { objectId: second!, channel: "\0", amount: 1 },
  ];
  const nulState = { ...ecology, surfaces: { zones: [], carried: nul } } as unknown as WorldState;
  const nulRows = [...worldRows(nulState)];
  expect(nulRows.filter(([table]) => table === "surface-carried")).toHaveLength(nul.length);
  same(worldStateFromRows(nulRows), nulState);

  // A header naming a table no collection uses is refused, not dropped.
  const [, , value] = rows[0]!;
  const forged = {
    ...(value as object),
    rowed: [...(value as { rowed: string[] }).rowed, "ghost"],
  };
  expect(() => worldStateFromRows([["world", "header", forged], ...rows.slice(1)])).toThrow(
    RowStoreError,
  );

  // The live world's rows are its own: no transaction can be opened on them from outside.
  const live = LiveWorld.from(ecology);
  expect("begin" in live).toBe(false);
  expect(live.fingerprint).toBe(fingerprintOfRows(live.rows()));
});

interface Nudge {
  readonly type: "test.nudged";
  readonly schemaVersion: 1;
  readonly simulationTime: SimTimeMs;
  readonly payload: Readonly<{ objectId: string }>;
}

/** A one-command kernel over world states whose invariant refuses when asked to. */
function nudgeKernel() {
  const commands = new CommandRegistry<WorldState, WorldKernelInput, Nudge, undefined>();
  const events = new EventRegistry();
  const reducers = new ReducerRegistry<WorldState, Nudge>();
  const invariants = new CheckRegistry<{ readonly payload: unknown }>();
  events.register({ type: "test.nudged", version: 1, owner: "test" });
  reducers.register({
    type: "test.nudged",
    version: 1,
    reduce: (state, event) =>
      createWorldState({
        ...state,
        revision: state.revision + 1n,
        entities: state.entities.map((entity) =>
          entity.objectId === event.payload.objectId
            ? { ...entity, containment: { ...entity.containment!, capacity: 3 } }
            : entity,
        ),
      } as WorldState),
  });
  commands.register({
    type: "test.nudge",
    version: 1,
    owner: "test",
    expectedRevision: "none",
    validatePayload: () => undefined,
    handler: ({ state, emit, workingState }) => {
      emit({
        type: "test.nudged",
        schemaVersion: 1,
        simulationTime: state.simulationTime,
        payload: { objectId: "bowl" },
      });
      return {
        projectionDelta: {
          schemaVersion: 1,
          partitionId: state.partitionId,
          fromRevision: state.revision,
          toRevision: workingState().revision,
          delta: workingState(),
        },
      };
    },
  });
  invariants.register({
    name: "test.refuse",
    version: 1,
    check: ({ payload }) =>
      (payload as { refuse: boolean }).refuse ? "payload.refuse" : undefined,
  });
  const created = createKernel<WorldState, WorldKernelInput, Nudge, undefined>({
    commands,
    events,
    reducers,
    preconditions: new CheckRegistry(),
    invariants,
    decodeInput: (input, live) => live?.state ?? input.partition.state,
    revisionOf: (state) => state.revision,
    deriveDelta: (initial, final) => ({
      schemaVersion: 1,
      partitionId: final.partitionId,
      fromRevision: initial.revision,
      toRevision: final.revision,
      delta: final,
    }),
  });
  if (!created.ok) throw new Error(created.error.code);
  return created.kernel;
}

function nudge(state: WorldState, refuse: boolean): WorldKernelInput {
  return {
    partition: {
      schemaVersion: 1,
      partitionId: state.partitionId,
      revision: state.revision,
      state,
    },
    input: {
      kind: "command",
      command: { commandId: "nudge", type: "test.nudge", payload: { schemaVersion: 1, refuse } },
    },
    simulationTime: state.simulationTime,
    policies: { schemaVersion: 1, policyVersions: {}, policy: {} },
    pack: { schemaVersion: 1, packId: "test", packVersion: "1", pack: { contentHash: "test" } },
    randomState: {},
    ids: { seed: { commandId: "nudge", eventIndex: 0, randomStream: "test" } },
  } as unknown as WorldKernelInput;
}
