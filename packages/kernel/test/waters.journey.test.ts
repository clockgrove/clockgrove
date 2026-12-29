// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 1
// test-claim: The mill sluice floats a movable board, soaks a sack and closes both faces of the stair at the same marks through waits and replay.
import { decodeOpaqueId } from "@clockgrove/contracts";
import { createWorldState, reduceWorldEvent, type WorldState } from "@clockgrove/domain";
import { expect, it } from "vitest";
import {
  decideVisitorMobility,
  elementScene,
  emptyVisitorSenses,
  executeWorldKernel,
  initialWorldElements,
  LiveWorld,
  passageHeld,
  recordHolder,
} from "../src/index.js";
import { afterFastening, decideFastening } from "../src/visitor/families/fastening.js";
import { environmentWorld, GOLDEN_SPEC, runChain } from "./environment.scenario.js";

it("opens the mill sluice and crosses three marks", async () => {
  const base = await environmentWorld({
    ...GOLDEN_SPEC,
    actors: [
      ["board", null],
      ["sack", null],
      ["miller", null],
    ],
    phases: [["day", 0, "bright"]],
    segments: [
      [4000, 0, "mild"],
      [20000, 10000, "mild"],
    ],
  });
  const policy = base.template.pack.pack.policy;
  const miller = base.state.entities.find((e) => e.objectId === "miller")!;
  const entities = base.state.entities
    .filter((e) => e !== miller)
    .map(({ needs: _, ...e }) => ({
      ...e,
      containment: { kind: "object" as const, capacity: 2 },
    }));
  const board = decodeOpaqueId("board", "ObjectId");
  const spaceId = decodeOpaqueId("zone", "SpaceId");
  const personaId = decodeOpaqueId("friend", "WorldPersonaId");
  const visitor = {
    spaceId,
    personaId,
    presentPersonas: [personaId],
    roles: [],
    senses: emptyVisitorSenses,
  };
  const named = (id: string) => ({ id, name: id, description: id });
  const pond = decodeOpaqueId("pond", "SpaceId");
  const spaces = [
    { ...named(pond), exits: [] },
    {
      ...named(spaceId),
      exits: [
        { name: "up", to: "loft" },
        { name: "out", to: pond },
      ],
    },
    { ...named("loft"), exits: [{ name: "down", to: spaceId }] },
  ];
  const map = {
    spaces,
    entrySpaceId: spaceId,
    entities: [named(board), named("sack")],
    spaceDefinitions: spaces.map(({ id }) => ({ id, version: 1, parent: null })),
    fastenings: [
      { id: "sluice", kind: "latch", on: { spaceId, exit: "up" }, withstands: 5, fastened: true },
    ],
    mobility: {
      bindings: [
        {
          policyId: "carry",
          policyVersion: "1",
          scopeType: "world",
          scopeId: base.state.worldId,
          rules: { pickup: "allow", crossSpace: "allow", drop: "allow", moveWithinSpace: "allow" },
        },
      ],
      acceptsGifts: [],
      archetypes: [{ id: "reference.weather", mobility: "world" }],
    },
  } as const;
  const gauge = {
    levels: ["Dry.", "Ankle deep.", "Knee deep.", "Over the stair."],
    deepAt: 3,
    phase: 0,
    level: 0,
    every: 1,
  };
  const elements = initialWorldElements(
    {
      entities: map.entities,
      game: { fire: true },
      elementClasses: [
        { material: "pine", class: "wood" },
        { material: "linen", class: "cloth" },
      ],
      facts: [
        { subject: "board", fact: "material", value: "pine", status: "confirmed" },
        { subject: "sack", fact: "heat", value: "burning", status: "confirmed" },
        { subject: "sack", fact: "material", value: "linen", status: "confirmed" },
        { subject: "board", fact: "mass", value: 100, status: "confirmed" },
        { subject: "sack", fact: "mass", value: 101, status: "confirmed" },
      ],
    },
    0n,
    policy.decisionIntervalMs,
    [
      {
        ...gauge,
        spaceId,
        driver: { fasteningId: "sluice", fastened: true },
        closes: [{ exit: "up", above: 2 }],
      },
      { ...gauge, spaceId: "pond", driver: "rise", every: 2 },
      { ...gauge, spaceId: "well", driver: "fall", level: 2 },
      { ...gauge, spaceId: "ditch", driver: "rain", level: 1 },
    ],
  )!;
  const dry = createWorldState({ ...base.state, entities: [...entities, miller], elements });
  const open = decideFastening(map, { state: dry, possessions: [] }, visitor, {
    kind: "unfasten",
    target: "up",
  });
  if (!open.ok || !open.change) throw new Error("sluice did not open");
  const start = {
    ...base,
    state: afterFastening(dry, open.change),
    schedules: base.schedules.filter((item) => item.payload.objectId === miller.objectId),
  };
  const held = (s: WorldState) => [
    passageHeld(map, s, spaceId, "up"),
    passageHeld(map, s, "loft", "down"),
  ];
  const height = (s: WorldState) => elementScene(s, policy).where.get(board)?.floatingAt;
  const full = runChain(start, "wait", 3000n);
  expect(
    full.events.flatMap((e) => (e.type === "elements.changed" ? [e.payload.levels] : [])),
  ).toEqual([
    [1, 0, 1, 0],
    [2, 1, 0, 0],
    [3, 1, 0, 0],
  ]);
  const first = runChain(start, "one", 1000n).world;
  expect(
    full.events.flatMap((e) => (e.type === "elements.changed" ? e.payload.changes : [])),
  ).toContainEqual({ kind: "put-out", objectId: "sack", by: "water" });
  expect(first.state.elements?.things.sack?.wetness).toBe("soaked");
  const second = runChain(first, "two", 2000n).world;
  const third = runChain(second, "three", 3000n).world;
  expect([first, second, third].map((w) => height(w.state))).toEqual([1, 2, 3]);
  expect(third.state.elements?.things.board?.wetness).toBe("dry");
  expect(held(second.state)).toEqual([false, false]);
  expect(held(third.state)).toEqual([true, true]);
  const shut = decideFastening(map, { state: third.state, possessions: [] }, visitor, {
    kind: "fasten",
    target: "up",
  });
  if (!shut.ok || !shut.change) throw new Error("sluice did not close");
  const drained = runChain(
    { ...third, state: afterFastening(third.state, shut.change) },
    "shut",
    4000n,
  ).world;
  expect(drained.state.elements?.waters?.map((b) => b.level)).toEqual([2, 2, 0, 1]);
  const safe = runChain({ ...start, state: dry }, "closed", 3000n).world;
  const body = (s: WorldState) => s.entities.find((e) => e.objectId === "miller");
  expect(body(full.world.state)).toEqual(body(safe.state));
  expect(body(third.state)?.needs).toBeDefined();
  expect(third.state.elements?.things.sack?.wetness).toBe("soaked");
  expect(third.state.elements).toEqual(full.world.state.elements);
  expect(full.events.reduce(reduceWorldEvent, start.state)).toEqual(full.world.state);
  expect(runChain(start, "bounded", 3000n, 8, 2).world.state).toEqual(full.world.state);
  const live = LiveWorld.from(start.state);
  const { input } = full.calls[0]!;
  const result = executeWorldKernel(
    { ...input, partition: { ...input.partition, state: live.current } },
    { live, mode: "production" },
  );
  if (!result.ok) throw new Error(result.error.path);
  expect(live.state).toEqual(full.world.state);
  const loaded = createWorldState({
    ...third.state,
    entities: entities.map((e) =>
      e.objectId === board ? e : { ...e, containment: { ...e.containment, containerId: board } },
    ),
  });
  expect(height(loaded)).toBeUndefined();
  const balanced = createWorldState({
    ...loaded,
    elements: {
      ...loaded.elements!,
      masses: [
        [board, 101],
        ["sack", 101],
      ],
    },
  });
  expect(height(balanced)).toBe(3);
  const fixed = createWorldState({
    ...start.state,
    elements: {
      ...start.state.elements!,
      masses: balanced.elements!.masses!,
      waters: elements.waters!.map((w) => ({ ...w, deepAt: w.spaceId === spaceId ? 1 : w.deepAt })),
    },
    entities: [
      ...balanced.entities.map((e) =>
        e.objectId === board
          ? {
              ...e,
              physics: {
                movable: false,
                shape: "box" as const,
                material: "pine",
                mass: 101,
                breakable: true,
              },
            }
          : e,
      ),
      miller,
    ],
  });
  const flooded = runChain({ ...start, state: fixed }, "fixed", 1000n);
  expect(height(flooded.world.state)).toBeUndefined();
  expect(flooded.world.state.elements?.things.board?.wetness).toBe("soaked");
  expect(flooded.world.state.elements?.things.sack?.wetness).toBe("soaked");
  expect(
    flooded.events.flatMap((e) => (e.type === "elements.changed" ? e.payload.changes : [])),
  ).toContainEqual({ kind: "put-out", objectId: "sack", by: "water" });
  const tie = { id: "chain", objectId: "sack", to: "post", fastened: true };
  const post = { ...entities[0]!, objectId: decodeOpaqueId("post", "ObjectId") };
  const tied = createWorldState({
    ...balanced,
    entities: [...balanced.entities, post],
    elements: { ...balanced.elements!, ties: [tie] },
  });
  expect(height({ ...tied, entities: balanced.entities })).toBe(3);
  expect(height(tied)).toBeUndefined();
  expect(height({ ...tied, fastenings: { latches: { chain: "open" }, braces: [] } })).toBe(3);
  expect(
    height({ ...balanced, elements: { ...balanced.elements!, ties: [{ ...tie, to: board }] } }),
  ).toBe(3);
  const picked = decideVisitorMobility(map, { state: third.state, possessions: [] }, visitor, {
    kind: "pickup",
    objectId: board,
  });
  if (!picked.ok) throw new Error(picked.code);
  const heldBoard = {
    ...picked,
    state: recordHolder(picked.state, board, picked.possessions[0]!.holder),
  };
  expect(height(heldBoard.state)).toBeUndefined();
  const cross = (exit: string, to: string) =>
    decideVisitorMobility(map, heldBoard, visitor, {
      kind: "crossSpace",
      spaceId: decodeOpaqueId(to, "SpaceId"),
      exit,
      frameId: miller.pose.frameId,
    });
  expect(cross("up", "loft")).toMatchObject({ ok: false, code: "fastened" });
  const moved = cross("out", pond);
  if (!moved.ok) throw new Error(moved.code);
  const dropped = decideVisitorMobility(
    map,
    moved,
    { ...visitor, spaceId: pond },
    { kind: "drop", objectId: board },
  );
  if (!dropped.ok) throw new Error(dropped.code);
  expect(height(recordHolder(dropped.state, board, null))).toBe(1);
});
