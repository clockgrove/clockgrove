// test-tier: 0
// test-seconds: 0.3
// test-claim: Movement routes through an open portal, crosses on leaving the near anchor and
//   reroutes once it closes

import { decodeAttributionEnvelope } from "@clockgrove/contracts";
import {
  CompositionError,
  createWorldState,
  fixedPoint,
  parseAnchorGraph,
  planSettlement,
  type WorldEntity,
  type WorldEvent,
  type WorldState,
} from "@clockgrove/domain";
import { describe, expect, it } from "vitest";
import { LiveWorld, routeAnchors } from "../src/index.js";
import { checkWorldInvariants, executeWorldKernel, type WorldKernelInput } from "../src/world.js";
import { containmentInput } from "./containment.scenario.js";
import {
  anchorGraph,
  movementInput,
  mover,
  spatialFixture,
  startPayload,
  toAnchor,
  toPose,
} from "./spatial.scenario.js";

/** A gate joining `den-mouth` to the `garden` region (which holds `garden-edge`). */
function gate(extra: Record<string, unknown> = {}, status = "open"): WorldEntity {
  return mover("gate", [4000n, 6000n], {
    portal: {
      status,
      endpoints: [
        { kind: "anchor", anchorId: "den-mouth" },
        { kind: "region", regionId: "garden", ...extra },
      ],
    },
  } as never);
}

function withState(base: WorldKernelInput, state: WorldState): WorldKernelInput {
  return {
    ...base,
    partition: { ...base.partition, state, revision: state.revision },
    simulationTime: state.simulationTime,
  };
}

function run(base: WorldKernelInput, type: string, payload: unknown, id: string) {
  const outcome = executeWorldKernel(movementInput(base, type, payload, id), { mode: "test" });
  if (!outcome.ok) return { refusal: outcome.error, events: [], state: base.partition.state };
  const t0 = base.partition.state.simulationTime;
  return {
    refusal: undefined,
    state: outcome.result.state,
    events: outcome.result.events.map((event) => [
      event.type,
      event.simulationTime - t0,
      (event.payload as { portalId?: string; regionId?: string }).portalId ??
        (event.payload as { regionId?: string }).regionId ??
        null,
    ]),
  };
}

const THROUGH_GATE = [
  ["movement.started", 0n, null],
  ["movement.portal-crossed", 1n, "gate"],
  ["movement.region-entered", 4167n, "garden"],
  ["movement.region-exited", 5000n, "garden"],
  ["movement.completed", 5000n, null],
];

/** The fixture without anchor edges, so the gate alone joins `den-mouth` and `garden-edge`. */
async function separated(status: string, at: readonly [bigint, bigint]) {
  const base = await spatialFixture([gate({}, status), mover("mover", at)]);
  const graph = parseAnchorGraph({ ...anchorGraph(), edges: [] });
  return withState(
    base,
    createWorldState({ ...base.partition.state, anchorGraphs: [graph] } as never),
  );
}

const UNREACHABLE = {
  code: "precondition-failed",
  path: "payload.destination",
  check: "movement.route@1",
};

describe("portal navigation (graph 3)", () => {
  it("refuses settlement across a guarded side even through an open gate", async () => {
    const base = await separated("open", [0n, 0n]);
    const item = mover("crate", [0n, 0n], {
      physics: { movable: true, mass: 320, material: "wood", shape: "box", breakable: false },
    });
    const state = createWorldState({
      ...base.partition.state,
      entities: [...base.partition.state.entities, item],
    });
    const attribution = decodeAttributionEnvelope({
      ...base.attribution,
      principalId: "local-scenario",
    });
    const { authorityDecisionId: _decision, ...intent } = attribution;
    const payload = {
      objectId: "crate",
      pose: { frameId: "ground-frame", frameVersion: 1, coordinates: ["8000", "6000"] },
    };
    const input = containmentInput(
      { ...withState(base, state), attribution, authorizedSpaceId: item.spaceId },
      "object.move_within_space",
      { schemaVersion: 1, ...payload },
    );
    if (input.input.kind !== "command") throw new Error("command required");
    const outcome = executeWorldKernel(
      {
        ...input,
        input: { ...input.input, command: { ...input.input.command, attribution: intent } },
      },
      { mode: "test" },
    );
    expect(outcome).toMatchObject({
      ok: false,
      error: { code: "precondition-failed", check: "physics.settlement@1", path: "payload.pose" },
    });
  });

  it("refuses the same settlement on a live world's place, with the gate in another space", async () => {
    const base = await separated("open", [0n, 0n]);
    const item = mover("crate", [0n, 0n], {
      physics: { movable: true, mass: 320, material: "wood", shape: "box", breakable: false },
    });
    const live = LiveWorld.from(
      createWorldState({
        ...base.partition.state,
        entities: [
          ...base.partition.state.entities.map((entity) =>
            entity.objectId === "gate" ? { ...entity, spaceId: "elsewhere" } : entity,
          ),
          item,
        ],
      } as never),
    );
    const attribution = decodeAttributionEnvelope({
      ...base.attribution,
      principalId: "local-scenario",
    });
    const { authorityDecisionId: _decision, ...intent } = attribution;
    const input = containmentInput(
      { ...withState(base, live.state), attribution, authorizedSpaceId: item.spaceId },
      "object.move_within_space",
      {
        schemaVersion: 1,
        objectId: "crate",
        pose: { frameId: "ground-frame", frameVersion: 1, coordinates: ["8000", "6000"] },
      },
    );
    if (input.input.kind !== "command") throw new Error("command required");
    const outcome = executeWorldKernel(
      {
        ...input,
        input: { ...input.input, command: { ...input.input.command, attribution: intent } },
      },
      { mode: "production", live },
    );
    expect(outcome).toMatchObject({
      ok: false,
      error: { code: "precondition-failed", check: "physics.settlement@1", path: "payload.pose" },
    });
  });

  it("routes through an open portal, crossing it on leaving the near anchor, and reroutes once it is closed", async () => {
    const base = await spatialFixture([gate(), mover("mover", [0n, 0n])]);
    const open = run(base, "movement.start", startPayload("mover", toAnchor("garden-edge")), "m1");
    expect(open.events).toEqual(THROUGH_GATE);
    const started = open.state.entities.find((entity) => entity.objectId === "mover")!.movement!;
    expect(started.portalSteps).toEqual([
      { portalId: "gate", from: "den-mouth", to: "garden-edge", waypoint: 1 },
    ]);

    const closed = run(base, "portal.close", { schemaVersion: 1, portalId: "gate" }, "c1");
    expect(closed.events).toEqual([["portal.closed", 0n, "gate"]]);
    const rerouted = run(
      withState(base, closed.state),
      "movement.start",
      startPayload("mover", toAnchor("garden-edge")),
      "m2",
    );
    const record = rerouted.state.entities.find((entity) => entity.objectId === "mover")!.movement!;
    expect(record.anchorPath).toEqual(["den-mouth", "porch-step", "fence-gap", "garden-edge"]);
    expect(record.portalSteps).toBeUndefined();
    expect(rerouted.events.some(([type]) => type === "movement.portal-crossed")).toBe(false);
  });

  it("keeps the crossing of a mover interrupted on the hop, so the portal may close behind it", async () => {
    const base = await spatialFixture([gate(), mover("mover", [0n, 0n])]);
    const t0 = base.simulationTime;
    const start = startPayload("mover", toAnchor("garden-edge"), { observeUntil: t0 });
    const moving = run(base, "movement.start", start, "m1");
    const stop = { schemaVersion: 1, objectId: "mover", at: t0 + 4500n };
    const stopped = run(withState(base, moving.state), "movement.interrupt", stop, "i1");
    expect(stopped.events).toEqual([
      ["movement.portal-crossed", 1n, "gate"],
      ["movement.region-entered", 4167n, "garden"],
      ["movement.interrupted", 4500n, null],
    ]);
    const close = { schemaVersion: 1, portalId: "gate" };
    expect(
      run(withState(base, stopped.state), "portal.close", close, "c1").refusal,
    ).toBeUndefined();
  });

  it("keeps a portal open on a live world while someone in another space has still to cross it", async () => {
    const base = await separated("open", [0n, 0n]);
    const start = {
      ...startPayload("mover", toAnchor("garden-edge")),
      observeUntil: base.simulationTime,
    };
    const { state } = run(base, "movement.start", start, "m1");
    const apart = createWorldState({
      ...state,
      entities: state.entities.map((entity) =>
        entity.objectId === "gate" ? { ...entity, spaceId: "elsewhere" } : entity,
      ),
    } as never);
    const close = { schemaVersion: 1, portalId: "gate" };
    for (const mode of ["test", "production"] as const) {
      const live = LiveWorld.from(apart);
      const input = movementInput(withState(base, live.current), "portal.close", close, "c1");
      expect(executeWorldKernel(input, { mode, live })).toMatchObject({
        ok: false,
        error: { path: "payload.portalId", check: "portal.transit@1" },
      });
    }
    // The gate alone may close; the same event is refused in replay while someone is on the way.
    const idle = withState(base, createWorldState({ ...base.partition.state } as never));
    const closed = executeWorldKernel(movementInput(idle, "portal.close", close, "c1"), {
      mode: "test",
    });
    if (!closed.ok) throw new Error(closed.error.path);
    const [event] = closed.result.events;
    expect(() => LiveWorld.from(apart).replay(event as WorldEvent)).toThrow("still has to cross");
  });

  it("leaves the shelter a portal walk starts in and enters the one it ends in (issue 204)", async () => {
    const hut = (id: string, x: bigint, y: bigint) =>
      mover(id, [x, y], { shelter: { rainProtection: 5000 } } as never);
    const base = await spatialFixture([
      gate(),
      hut("den", 0n, 0n),
      mover("mover", [0n, 0n], { locationId: "den" } as never),
      hut("shed", 8000n, 6000n),
    ]);
    const use = { schemaVersion: 1, objectId: "mover", portalId: "gate", unitsPerSecond: 2000n };
    const outcome = executeWorldKernel(movementInput(base, "portal.use", use, "u1"), {
      mode: "test",
    });
    if (!outcome.ok) throw new Error(outcome.error.path);
    const t0 = base.simulationTime;
    const moves = outcome.result.events.map((event) => [
      event.type,
      event.simulationTime - t0,
      (event.payload as { locationId?: string | null }).locationId,
    ]);
    expect(moves).toEqual([
      ["location.changed", 0n, null],
      ...THROUGH_GATE.map(([type, time]) => [type, time, undefined]),
      ["location.changed", 5000n, "shed"],
    ]);
  });

  it("routes a start off the anchor graph through a portal that separates it, or refuses", async () => {
    const open = await separated("open", [100n, 0n]);
    const through = run(
      open,
      "movement.start",
      startPayload("mover", toAnchor("garden-edge")),
      "m1",
    );
    expect(through.events).toEqual([
      ["movement.started", 0n, null],
      ["movement.portal-crossed", 51n, "gate"],
      ["movement.region-entered", 4217n, "garden"],
      ["movement.region-exited", 5050n, "garden"],
      ["movement.completed", 5050n, null],
    ]);
    const record = through.state.entities.find((entity) => entity.objectId === "mover")!.movement!;
    expect(record.anchorPath).toEqual(["den-mouth", "garden-edge"]);
    expect(record.portalSteps).toEqual([
      { portalId: "gate", from: "den-mouth", to: "garden-edge", waypoint: 2 },
    ]);
    const closed = await separated("closed", [100n, 0n]);
    const toGarden = startPayload("mover", toAnchor("garden-edge"));
    expect(run(closed, "movement.start", toGarden, "m2").refusal).toEqual(UNREACHABLE);
    const intoGarden = startPayload("mover", toPose(7000n, 6000n));
    expect(run(closed, "movement.start", intoGarden, "m3").refusal).toEqual(UNREACHABLE);
    const onAnchor = await separated("closed", [0n, 0n]);
    expect(run(onAnchor, "movement.start", intoGarden, "m4").refusal).toEqual(UNREACHABLE);
  });

  it("keeps a point in the yard by a closed gate on the yard side, not the nearest anchor's across the fence", async () => {
    const base = await spatialFixture([gate({}, "closed"), mover("mover", [3500n, 4000n])]);
    const f = fixedPoint;
    const edges = [
      { from: "den-mouth", to: "porch-step", cost: f(4000n) },
      { from: "fence-gap", to: "garden-edge", cost: f(4000n) },
    ];
    const yard = {
      regionId: "yard",
      version: 1,
      frameId: anchorGraph().frameId,
      frameVersion: 1,
      shape: { kind: "rectangle", min: [f(-1000n), f(-1000n)], max: [f(5000n), f(4500n)] },
    };
    const state = createWorldState({
      ...base.partition.state,
      spatialRegions: [...(base.partition.state.spatialRegions ?? []), yard],
      anchorGraphs: [parseAnchorGraph({ ...anchorGraph(), edges })],
    } as never);
    const walk = run(
      withState(base, state),
      "movement.start",
      startPayload("mover", toPose(1000n, 2000n)),
      "m1",
    );
    expect(walk.refusal).toBeUndefined();
    const record = walk.state.entities.find((entity) => entity.objectId === "mover")!.movement!;
    expect(record.anchorPath).toEqual([]);
    expect(record.portalSteps).toBeUndefined();
  });

  it("keeps a mover stopped off-anchor past a portal on the side of the anchor it crossed to", async () => {
    const base = await separated("open", [0n, 0n]);
    const t0 = base.simulationTime;
    const start = startPayload("mover", toAnchor("garden-edge"), {
      observeUntil: t0,
    });
    const moving = run(base, "movement.start", start, "m1");
    const stop = { schemaVersion: 1, objectId: "mover", at: t0 + 2000n };
    const stopped = run(withState(base, moving.state), "movement.interrupt", stop, "i1");
    expect(stopped.events).toEqual([
      ["movement.portal-crossed", 1n, "gate"],
      ["movement.interrupted", 2000n, null],
    ]);
    const pose = stopped.state.entities.find((entity) => entity.objectId === "mover")!.pose;
    // Stopped at (3200, 2400): off every anchor, outside every region, nearest to porch-step.
    expect(pose.coordinates).toEqual([fixedPoint(3200n), fixedPoint(2400n)]);
    const physical = createWorldState({
      ...stopped.state,
      entities: stopped.state.entities.map((entity) =>
        entity.objectId === "mover"
          ? {
              ...entity,
              physics: {
                movable: true,
                mass: 320,
                material: "wood",
                shape: "box" as const,
                breakable: false,
              },
            }
          : entity,
      ),
    });
    expect(
      planSettlement(
        physical,
        {
          objectId: "mover",
          pose: { frameId: "ground-frame", frameVersion: 1, coordinates: ["8000", "6000"] },
        },
        decodeAttributionEnvelope({ ...base.attribution, principalId: "local-scenario" }),
      ).ok,
    ).toBe(true);
    const back = run(
      withState(base, stopped.state),
      "movement.start",
      startPayload("mover", toAnchor("den-mouth")),
      "m2",
    );
    expect(back.refusal).toBeUndefined();
    const record = back.state.entities.find((entity) => entity.objectId === "mover")!.movement!;
    expect(record.anchorPath).toEqual(["garden-edge", "den-mouth"]);
    expect(record.portalSteps).toEqual([
      { portalId: "gate", from: "garden-edge", to: "den-mouth", waypoint: 2 },
    ]);
  });

  it("passes an actor through with portal.use and refuses with stable codes", async () => {
    const base = await spatialFixture([gate(), mover("mover", [0n, 0n])]);
    const use = {
      schemaVersion: 1,
      objectId: "mover",
      portalId: "gate",
      unitsPerSecond: fixedPoint(2000n),
    };
    expect(run(base, "portal.use", use, "u1").events).toEqual(THROUGH_GATE);

    const moving = run(base, "portal.use", { ...use, observeUntil: base.simulationTime }, "u2");
    const closeInTransit = run(
      withState(base, moving.state),
      "portal.close",
      { schemaVersion: 1, portalId: "gate" },
      "c2",
    );
    expect(closeInTransit.refusal).toEqual({
      code: "precondition-failed",
      path: "payload.portalId",
      check: "portal.transit@1",
    });
    expect(run(withState(base, moving.state), "portal.use", use, "u3").refusal).toEqual({
      code: "precondition-failed",
      path: "payload.objectId",
      check: "portal.active-object@1",
    });
    expect(run(base, "portal.open", { schemaVersion: 1, portalId: "gate" }, "o1").refusal).toEqual({
      code: "precondition-failed",
      path: "payload.portalId",
      check: "portal.state@1",
    });
    expect(
      run(base, "portal.close", { schemaVersion: 1, portalId: "mover" }, "c3").refusal,
    ).toEqual({
      code: "precondition-failed",
      path: "payload.portalId",
      check: "portal.known@1",
    });
    const elsewhere = await spatialFixture([gate(), mover("mover", [4000n, 0n])]);
    expect(run(elsewhere, "portal.use", use, "u4").refusal).toEqual({
      code: "precondition-failed",
      path: "payload.portalId",
      check: "portal.reachable@1",
    });
    const retired = await spatialFixture([
      gate(),
      mover("mover", [0n, 0n], { lifecycle: { status: "retired" } }),
    ]);
    expect(run(retired, "portal.use", use, "u5").refusal).toEqual({
      code: "precondition-failed",
      path: "payload.objectId",
      check: "portal.active-object@1",
    });
  });

  it("refuses portals that leave the partition, link to themselves or name unknown places", async () => {
    const { partition } = await spatialFixture([gate()]);
    const refusal = (portal: WorldEntity) => {
      try {
        createWorldState({ ...partition.state, entities: [portal] });
      } catch (error) {
        if (error instanceof CompositionError) return [error.code, error.path];
        throw error;
      }
      return undefined;
    };
    const at = "state.entities[0].portal.endpoints[1]";
    expect(refusal(gate({ worldId: "other-world" }))).toEqual(["cross-world", `${at}.worldId`]);
    expect(refusal(gate({ partitionId: "other-partition" }))).toEqual([
      "cross-partition",
      `${at}.partitionId`,
    ]);
    expect(refusal(gate({ worldId: partition.state.worldId }))).toBeUndefined();
    const place = (endpoint: unknown) =>
      mover("gate", [0n, 0n], {
        portal: {
          status: "open",
          endpoints: [{ kind: "anchor", anchorId: "den-mouth" }, endpoint],
        },
      } as never);
    expect(refusal(place({ kind: "anchor", anchorId: "den-mouth" }))).toEqual(["self-link", at]);
    expect(refusal(place({ kind: "anchor", anchorId: "nowhere" }))).toEqual([
      "unknown-endpoint",
      `${at}.anchorId`,
    ]);
    expect(refusal(place({ kind: "region", regionId: "nowhere" }))).toEqual([
      "unknown-endpoint",
      `${at}.regionId`,
    ]);
  });

  it("prefers an anchor edge, then the smaller portal id, between equal-cost links", () => {
    const graph = parseAnchorGraph({
      graphId: "pair",
      version: 1,
      frameId: "ground-frame",
      frameVersion: 1,
      anchors: [
        { anchorId: "a", coordinates: [0n, 0n] },
        { anchorId: "b", coordinates: [1000n, 0n] },
      ],
      edges: [],
    });
    const portal = (portalId: string) => ({ portalId, from: "a", to: "b", cost: 1000n });
    expect(routeAnchors(graph, "a", "b", [portal("q"), portal("p")])?.via).toEqual(["p"]);
    const linked = { ...graph, edges: [{ from: "a", to: "b", cost: fixedPoint(1000n) }] };
    expect(routeAnchors(linked, "a", "b", [portal("p")])?.via).toEqual([null]);
    expect(routeAnchors(graph, "a", "b")).toBeUndefined();
  });
});

describe("movement event authority", () => {
  const fake = (type: string, objectId: string, time = 5n) =>
    ({ type, simulationTime: time, payload: { objectId } }) as never;
  const check = async (command: string, events: readonly unknown[]) => {
    const base = await spatialFixture([mover("mover", [0n, 0n]), mover("other", [1n, 1n])]);
    const state = base.partition.state;
    const refused = checkWorldInvariants(
      state,
      state,
      events as never,
      command as never,
      undefined,
      { objectId: "mover" },
    );
    // The fabricated events trip other invariants; only the event authority is under test.
    return refused?.check?.includes("event-authority") ? refused.path : undefined;
  };

  it("keeps the mover's movement events to the command that owns them", async () => {
    expect(await check("movement.start", [fake("movement.started", "mover")])).toBeUndefined();
    expect(await check("movement.start", [fake("movement.replanned", "mover")])).toBe(
      "events[0].type",
    );
    expect(await check("movement.start", [fake("movement.interrupted", "mover")])).toBe(
      "events[0].type",
    );
    expect(await check("movement.interrupt", [fake("movement.completed", "mover")])).toBe(
      "events[0].type",
    );
    expect(await check("movement.interrupt", [fake("movement.started", "mover")])).toBe(
      "events[0].type",
    );
  });

  it("takes other objects' movement events from the world time", async () => {
    expect(
      await check("movement.interrupt", [fake("movement.completed", "other")]),
    ).toBeUndefined();
  });

  it("accepts the mover's death interruption only with its death at the same time", async () => {
    const died = fake("lifecycle.died", "mover");
    expect(
      await check("movement.start", [fake("movement.interrupted", "mover"), died]),
    ).toBeUndefined();
    expect(await check("movement.start", [fake("movement.interrupted", "mover")])).toBe(
      "events[0].type",
    );
    expect(
      await check("movement.start", [
        fake("movement.interrupted", "mover"),
        fake("lifecycle.died", "mover", 6n),
      ]),
    ).toBe("events[0].type");
    expect(
      await check("movement.start", [
        fake("movement.interrupted", "mover"),
        fake("lifecycle.died", "other"),
      ]),
    ).toBe("events[0].type");
  });
});

describe("movement scope and uniqueness", () => {
  const fake = (type: string, objectId: string, extra: object = {}) =>
    ({ type, simulationTime: 5n, payload: { objectId, ...extra } }) as never;
  const run = async (events: readonly unknown[], change?: (entity: WorldEntity) => WorldEntity) => {
    const base = await spatialFixture([
      mover("mover", [0n, 0n]),
      mover("other", [1n, 2n], { resource: { kind: "food", quantity: 2 } } as never),
      mover("walker", [2n, 1n], {
        actor: {
          integratedAt: 0n,
          meters: [
            { name: "hunger", value: 0, remainder: 0n, perInterval: 0 },
            { name: "wetness", value: 0, remainder: 0n, perInterval: 0 },
          ],
        },
      } as never),
    ]);
    const initial = base.partition.state;
    const final = {
      ...initial,
      simulationTime: initial.simulationTime + 5n,
      revision: initial.revision + BigInt(events.length),
      entities: initial.entities.map((entity) => change?.(entity) ?? entity),
    };
    const at = (event: { simulationTime: bigint }) => ({
      ...event,
      simulationTime: initial.simulationTime + event.simulationTime,
    });
    return checkWorldInvariants(
      initial,
      final as never,
      (events as { simulationTime: bigint }[]).map(at) as never,
      "movement.start",
      undefined,
      { objectId: "mover" },
    );
  };
  const moved =
    (objectId: string) =>
    (entity: WorldEntity): WorldEntity =>
      entity.objectId === objectId
        ? {
            ...entity,
            pose: { ...entity.pose, coordinates: [...entity.pose.coordinates].reverse() as never },
          }
        : entity;

  it("lets an event change only the fields its type owns", async () => {
    const events = [fake("movement.started", "mover"), fake("needs.changed", "other")];
    expect(await run(events)).toBeUndefined();
    // A needs change names the object but owns only its needs, not its pose.
    expect(await run(events, moved("other"))).toMatchObject({
      check: "movement.scope@5",
      path: "state.entities[1]",
    });
    // A routine mover's movement event owns its pose.
    const walked = [fake("movement.started", "mover"), fake("movement.completed", "walker")];
    expect(await run(walked, moved("walker"))).toBeUndefined();
  });

  it("refuses movement events of an object no routine moves", async () => {
    expect(
      await run([fake("movement.started", "mover"), fake("movement.completed", "other")]),
    ).toMatchObject({ check: "movement.scope@5", path: "events" });
  });

  it("requires a movement event of the mover", async () => {
    expect(await run([fake("needs.changed", "other")])).toMatchObject({
      check: "movement.scope@5",
      path: "events",
    });
  });

  it("lets only a consumption repeat", async () => {
    const started = fake("movement.started", "mover");
    expect(
      await run([started, fake("lifecycle.died", "other"), fake("lifecycle.died", "other")]),
    ).toMatchObject({ check: "movement.events-ordered-and-unique@3", path: "events[2]" });
    const eaten = fake("resource.consumed", "other", { kind: "food", quantity: 1 });
    expect(
      await run([started, eaten, eaten], (entity) =>
        entity.objectId === "other"
          ? ({ ...entity, resource: { kind: "food", quantity: 0 } } as never)
          : entity,
      ),
    ).toBeUndefined();
  });
});
