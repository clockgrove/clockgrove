// test-tier: 0
// test-seconds: 1
// test-claim: Play time drives witnessed resident exchanges and delivery credit under visitor load and reach rules, with exact event replay.

import type { EventId, ObjectId, SimTimeMs, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import {
  answerDelivery,
  createWorldState,
  offerDelivery,
  type WorldState,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import { foldWorldPerceptions } from "../src/cognition/perceptions.js";
import {
  decideRecall,
  emptyVisitorSenses,
  executeWorldKernel,
  LiveWorld,
  recordHolder,
  type WorldKernelInput,
} from "../src/index.js";
import { withSharedWorld } from "../src/world/executing.js";
import { GROUND, movementInput, mover, spatialFixture } from "./spatial.scenario.js";

async function walk(
  mass = 1,
  blocked = false,
  lit = true,
  scenario?: "guard" | "drop" | "give" | "swap",
) {
  const character = { conversationMode: "cognitive" } as const;
  const object = { containment: { kind: "object", capacity: 1 } } as const;
  const yard = { spaceId: "yard" as SpaceId };
  const guard =
    scenario === "guard"
      ? {
          ownership: {
            owner: { kind: "character" as const, objectId: "keeper" as ObjectId },
            by: "claim" as const,
            since: 0n as SimTimeMs,
          },
        }
      : {};
  const gift = scenario && scenario !== "guard";
  const donor = { kind: "character" as const, objectId: "keeper" as ObjectId };
  const fixture = await spatialFixture([
    mover("courier", [0n, 0n], character),
    mover("keeper", [0n, 0n], character),
    mover("pin", [0n, 0n], object),
    mover("bell", [0n, 0n], { ...object, ...yard, ...guard }),
    mover("letter", [0n, 0n], { ...object, ...guard }),
    ...(gift ? [mover("secret", [0n, 0n], { ...object, heldBy: donor })] : []),
    mover("lamp", [0n, 0n], { spaceId: "loft" as SpaceId, ...(lit && { burning: true as const }) }),
    mover("witness", [0n, 0n], gift ? character : { ...character, ...yard }),
  ]);
  const { state } = fixture.partition;
  const recipient = { kind: "character", objectId: "courier" as ObjectId } as const;
  const offered = offerDelivery(
    [],
    {
      deliveryId: "secret",
      debtor: donor,
      creditor: recipient,
      give: { objectId: "secret" },
      deadline: 20000n as SimTimeMs,
    },
    donor,
    state.simulationTime,
  )!;
  const deliveries = answerDelivery(offered, "secret", recipient, "accept", state.simulationTime)!;
  const base = gift
    ? {
        ...fixture,
        partition: { ...fixture.partition, state: createWorldState({ ...state, deliveries }) },
      }
    : fixture;
  const name = (id: string) => ({
    id,
    name: id,
    description: id,
    ...(id === "secret" && { discoverBy: "touch" as const }),
  });
  const spaces = ["zone", "yard", "loft"].map((id) => ({
    ...name(id),
    ...(id === "loft" && { lights: ["zone"] }),
    ...(id === "zone" && { dark: true }),
    exits: [
      {
        name: "across",
        to: id === "zone" ? "yard" : "zone",
        ...(blocked && { way: { high: true as const } }),
      },
      { name: "other", to: id === "zone" ? "yard" : "zone" },
    ],
  }));
  const map = {
    entrySpaceId: "zone",
    spaces,
    entities: base.partition.state.entities.map((e) => name(e.objectId)),
    spaceDefinitions: spaces.map(({ id }) => ({
      id,
      version: 1,
      parent: null,
      frame: { frameId: GROUND },
    })),
    carrying: true,
    facts: [
      { subject: "bell", fact: "mass", value: mass },
      { subject: "bell", fact: "material", value: "clay" },
    ],
    mobility: {
      acceptsGifts: ["keeper", "courier"],
      archetypes: [{ id: "fixture.object", mobility: "world" }],
      bindings: [
        {
          policyId: "open",
          policyVersion: "1",
          scopeType: "world",
          scopeId: "world",
          rules: {
            pickup: "allow",
            give: "allow",
            drop: "allow",
            crossSpace: "allow",
            moveWithinSpace: "allow",
          },
        },
      ],
    },
    residentRounds: gift
      ? [
          {
            actorId: "witness",
            startSpaceId: "zone",
            intervalMs: 1500,
            steps: [{ kind: "take", objectId: "secret" }],
          },
          {
            actorId: "keeper",
            startSpaceId: "zone",
            intervalMs: 500,
            steps: [{ kind: "give", objectId: "secret", recipientId: "courier" }],
          },
          {
            actorId: "courier",
            startSpaceId: "zone",
            intervalMs: 1000,
            steps: [
              scenario === "give"
                ? { kind: "give", objectId: "secret", recipientId: "keeper" }
                : scenario === "drop"
                  ? { kind: "drop", objectId: "secret" }
                  : { kind: "swap", leaveId: "secret", objectId: "pin" },
            ],
          },
        ]
      : [
          {
            actorId: "courier",
            startSpaceId: "zone",
            intervalMs: 1000,
            steps: [
              { kind: "take", objectId: "bell" },
              { kind: "take", objectId: "pin" },
              { kind: "go", exit: "across" },
              { kind: "swap", objectId: "bell", leaveId: "pin" },
              { kind: "go", exit: "across" },
              { kind: "drop", objectId: "bell" },
              { kind: "take", objectId: "letter" },
              { kind: "give", objectId: "letter", recipientId: "keeper" },
            ],
          },
        ],
  } as const;
  const input = movementInput(base, "world.advance", {
    schemaVersion: 1,
    targetTime: 8000n,
    maxInputs: 1024,
    maxEvents: 100,
  });
  const run = () => {
    const answer = executeWorldKernel({ ...input, search: { map } } as WorldKernelInput, {
      mode: "test",
    });
    if (!answer.ok) throw new Error(JSON.stringify(answer.error));
    const live = LiveWorld.from(base.partition.state);
    const production = executeWorldKernel(
      {
        ...input,
        search: { map },
        partition: { ...input.partition, state: live.current },
      } as WorldKernelInput,
      { mode: "production", live },
    );
    if (!production.ok) throw new Error(JSON.stringify(production.error));
    expect(production.result.events).toEqual(answer.result.events);
    expect(live.state).toEqual(answer.result.state);
    const replayed = LiveWorld.from(base.partition.state);
    for (const event of production.result.events) replayed.replay(event);
    expect(replayed.state).toEqual(answer.result.state);
    return { before: base.partition.state, base, map, ...answer.result };
  };
  return withSharedWorld(scenario === "guard", run);
}

it("walks, swaps, drops and gives in play time with only local witnesses", async () => {
  const { before, state, events, base, map } = await walk();
  expect(events.find((event) => event.type === "resident.took")?.attribution.effectiveActorId).toBe(
    "courier",
  );
  // Stop before the swap, then resume with another command from the committed cursor.
  let current = base;
  for (const targetTime of [3000n, 8000n]) {
    const next = movementInput(
      current,
      "world.advance",
      { schemaVersion: 1, targetTime, maxInputs: 1024, maxEvents: 100 },
      "through-" + targetTime,
    );
    const result = executeWorldKernel({ ...next, search: { map } } as WorldKernelInput, {
      mode: "test",
    });
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    const after = result.result.state;
    if (targetTime === 3000n)
      expect(after.residentRounds).toEqual([{ actorId: "courier", index: 3, nextAt: 4000n }]);
    current = {
      ...current,
      partition: { ...current.partition, state: after, revision: after.revision },
      simulationTime: after.simulationTime,
    };
  }
  expect(current.partition.state.entities).toEqual(state.entities);
  expect(current.partition.state.residentRounds).toEqual(state.residentRounds);
  const fell = { objectId: "bell", how: "fall", from: "whole", to: "cracked" };
  expect(
    events
      .filter((e) => e.type.startsWith("resident.") && e.type !== "resident.stepped")
      .map((e) => [e.simulationTime, e.type, e.payload]),
  ).toMatchObject([
    [2000n, "resident.took", { objectId: "pin", spaceId: "zone" }],
    [4000n, "resident.dropped", { objectId: "pin", spaceId: "yard" }],
    [4000n, "resident.took", { objectId: "bell", spaceId: "yard" }],
    [6000n, "resident.dropped", { objectId: "bell", spaceId: "zone", damage: { changes: [fell] } }],
    [7000n, "resident.took", { objectId: "letter", spaceId: "zone" }],
    [8000n, "resident.gave", { objectId: "letter", recipientId: "keeper" }],
  ]);
  const thing = (id: string) => state.entities.find((e) => e.objectId === id);
  expect(thing("pin")?.spaceId).toBe("yard");
  expect(thing("pin")?.heldBy).toBeUndefined();
  expect(thing("bell")?.spaceId).toBe("zone");
  expect(thing("bell")?.heldBy).toBeUndefined();
  expect(thing("bell")?.damage?.step).toBe("cracked");
  expect(thing("letter")?.heldBy).toEqual({ kind: "character", objectId: "keeper" });
  expect(state.residentRounds).toEqual([{ actorId: "courier", index: 0, nextAt: null }]);
  const replay = foldWorldPerceptions(
    before,
    events.map((kernelEvent, i) => ({ commandId: "walk", eventId: "event-" + i, kernelEvent })),
    {
      policyVersion: "eyes@1",
      actors: ["keeper", "witness"],
      modality: "sight",
      modalities: {},
      policy: {
        version: 3,
        modalities: [{ modality: "sight", range: 1000 }],
        access: [],
        attention: [],
        occlusions: [],
        subscribers: [],
        viewers: [],
      },
    },
  );
  expect(replay.state).toEqual(state);
  expect(
    replay.perceptions.flatMap(({ draft }) =>
      draft.payload.sourceEventType === "resident.took" && draft.payload.perceived
        ? [[draft.actorId, draft.payload.perceived]]
        : [],
    ),
  ).toMatchObject([
    ["keeper", { actorId: "courier", targetId: "pin", spaceId: "zone" }],
    ["witness", { actorId: "courier", targetId: "bell", spaceId: "yard" }],
    ["keeper", { actorId: "courier", targetId: "letter", spaceId: "zone" }],
  ]);
  expect((await walk()).events).toEqual(events);
});
it("retains the offer when the replacement exceeds ordinary strength", async () => {
  const { state } = await walk(25001);
  expect(state.entities.find((e) => e.objectId === "pin")?.heldBy).toEqual({
    kind: "character",
    objectId: "courier",
  });
  expect(state.entities.find((e) => e.objectId === "bell")?.spaceId).toBe("yard");
});

it("waits at a blocked named exit even when a parallel way is open", async () => {
  const { state, base, events } = await walk(1, true);
  expect(state.entities.find((e) => e.objectId === "courier")?.spaceId).toBe("zone");
  expect(state.residentRounds).toEqual([
    { actorId: "courier", index: 2, retryAt: 4000n, nextAt: null },
  ]);
  expect(events.filter((e) => e.type === "resident.stepped").map((e) => e.simulationTime)).toEqual([
    1000n,
    2000n,
    3000n,
  ]);
  // Reopen the named exit after the 8000 ms tick. The next attempt is due at 9000.
  const { map } = await walk();
  const current = { ...base, partition: { ...base.partition, state, revision: state.revision } };
  const input = movementInput(
    current,
    "world.advance",
    { schemaVersion: 1, targetTime: 9000n, maxInputs: 1024, maxEvents: 100 },
    "opened",
  );
  const resumed = executeWorldKernel({ ...input, search: { map } } as WorldKernelInput, {
    mode: "test",
  });
  if (!resumed.ok) throw new Error(JSON.stringify(resumed.error));
  expect(
    resumed.result.events
      .filter((e) => e.type === "character.arrived")
      .map((e) => e.simulationTime),
  ).toEqual([9000n]);
});

it("reads a forced gate on arrival by the light a player holds next door", async () => {
  const { base, map, before } = await walk();
  const policy = {
    ...map,
    fastenings: [
      {
        id: "gate",
        kind: "latch",
        on: { spaceId: "zone", exit: "across" },
        withstands: 10,
        fastened: true,
      },
    ],
  } as const;
  const state = createWorldState({
    ...before,
    fastenings: { latches: { gate: "broken" }, braces: [], forceEvents: { gate: "forced" } },
    entities: before.entities.map((thing) =>
      thing.objectId === "lamp"
        ? { ...thing, heldBy: { kind: "persona" as const, personaId: "ann" as WorldPersonaId } }
        : thing,
    ),
  });
  const input = movementInput(
    { ...base, partition: { ...base.partition, state } },
    "world.advance",
    {
      schemaVersion: 1,
      targetTime: 5000n,
      maxInputs: 1024,
      maxEvents: 100,
    },
  );
  const outcome = executeWorldKernel(
    { ...input, search: { map: policy }, people: { policy, possessions: [] } } as WorldKernelInput,
    { mode: "test" },
  );
  if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
  expect(
    outcome.result.events.flatMap((event) =>
      event.type === "character.arrived" && event.payload.spaceId === "zone"
        ? (event.payload.marks ?? [])
        : [],
    ),
  ).toEqual([{ eventId: "forced" }]);
});

it("cannot take or find an unfamiliar way when the adjacent lamp goes out", async () => {
  const { state } = await walk(1, false, false);
  expect(state.entities.find((e) => e.objectId === "pin")?.heldBy).toBeUndefined();
  expect(state.residentRounds).toEqual([
    { actorId: "courier", index: 2, retryAt: 4000n, nextAt: null },
  ]);
});

it("retires a due cursor when its actor or installed round is gone", async () => {
  const { map, base } = await walk();
  const cursor = { actorId: "courier" as ObjectId, index: 1, nextAt: 2000n as SimTimeMs };
  for (const missing of ["actor", "map"]) {
    const fixture = missing === "actor" ? await spatialFixture() : base;
    const state = {
      ...fixture.partition.state,
      residentRounds: [cursor],
    };
    const input = movementInput(fixture, "world.advance", {
      schemaVersion: 1,
      targetTime: 3000n,
      maxInputs: 1024,
      maxEvents: 100,
    });
    const result = executeWorldKernel(
      {
        ...input,
        partition: { ...fixture.partition, state },
        search: missing === "actor" ? { map } : undefined,
      } as WorldKernelInput,
      { mode: "test" },
    );
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    expect(result.result.state.simulationTime).toBe(3000n);
    expect(result.result.state.residentRounds).toEqual([{ ...cursor, nextAt: null }]);
    const replay = LiveWorld.from(state);
    for (const event of result.result.events) replay.replay(event);
    expect(replay.state).toEqual(result.result.state);
  }
});

it("respects the owner guard on a take and a swap without losing the offer", async () => {
  const { events, state } = await walk(1, false, true, "guard");
  expect(events.filter((e) => e.type === "resident.took").map((e) => e.payload.objectId)).toEqual([
    "pin",
  ]);
  expect(events.some((e) => e.type === "resident.dropped" || e.type === "resident.gave")).toBe(
    false,
  );
  expect(state.entities.find((e) => e.objectId === "pin")?.heldBy).toEqual({
    kind: "character",
    objectId: "courier",
  });
  expect(state.entities.find((e) => e.objectId === "bell")?.spaceId).toBe("yard");
});
it("lets a recipient drop, give and offer hidden gifts from their own hand", async () => {
  for (const [step, expected] of [
    ["drop", ["resident.dropped"]],
    ["give", ["resident.gave"]],
    ["swap", ["resident.dropped", "resident.took"]],
  ] as const) {
    const { before, state, events } = await walk(1, false, true, step);
    expect(before.deliveries).toMatchObject([{ deliveryId: "secret", remaining: 1 }]);
    expect(state.deliveries).toBeUndefined();
    expect(
      events
        .filter(
          (e) =>
            e.type === "resident.gave" ||
            e.type === "resident.dropped" ||
            e.type === "resident.took",
        )
        .map((e) => [e.type, e.payload.actorId, e.payload.objectId]),
    ).toEqual([
      ["resident.gave", "keeper", "secret"],
      ...expected.map((type) => [type, "courier", type === "resident.took" ? "pin" : "secret"]),
    ]);
  }
});

it("waits quietly after a remote refusal until traffic comes back through the exit", async () => {
  const { base, map } = await walk();
  const yard = {
    spaceId: "yard" as SpaceId,
    placeId: "outside",
    frameId: "yard-ground" as typeof GROUND,
  };
  const route = {
    ...map,
    spaceDefinitions: map.spaceDefinitions.map((room) =>
      room.id === "yard" ? { ...room, frame: { frameId: yard.frameId } } : room,
    ),
    residentRounds: [
      {
        actorId: "courier",
        startSpaceId: "zone",
        intervalMs: 1000,
        steps: [{ kind: "go", exit: "across" }],
      },
    ],
  };
  const step = (state: WorldState, type: string, payload: object, extra: object = {}) => {
    const current = { ...base, partition: { ...base.partition, state, revision: state.revision } };
    const input = movementInput(
      current,
      type,
      { schemaVersion: 1, ...payload },
      type + state.revision,
    );
    const result = executeWorldKernel({ ...input, ...extra } as WorldKernelInput, { mode: "test" });
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    const replay = LiveWorld.from(state);
    for (const event of result.result.events) replay.replay(event);
    expect(replay.state).toEqual(result.result.state);
    return result.result;
  };
  const advance = (state: WorldState, targetTime: bigint) =>
    step(
      state,
      "world.advance",
      { targetTime, maxInputs: 1024, maxEvents: 100 },
      { search: { map: route }, otherRooms: [yard] },
    );
  const inside = {
    ...base.partition.state,
    place: { placeId: "inside", first: true as const },
    entities: base.partition.state.entities.filter((e) => e.spaceId !== "yard"),
  };
  const left = advance(inside, 1000n);
  const departure = left.events.find((e) => e.type === "place.departed");
  if (departure?.type !== "place.departed") throw new Error("expected round departure");
  const answer = { departureEventId: "left" as EventId };
  const crossing = {
    ...answer,
    departedAt: departure.simulationTime,
    departure: departure.payload,
  };
  const outside = {
    ...(await spatialFixture([mover("porter", [0n, 0n])])).partition.state,
    place: { placeId: "outside" },
    simulationTime: departure.simulationTime,
  };
  const refused = step(outside, "place.arrive", answer, { crossing });
  const check = "place.no-room";
  expect(refused.events).toMatchObject([{ type: "place.refused", payload: { check } }]);
  const back = step(left.state, "place.return", answer, {
    crossing: { ...crossing, refusal: { eventId: "refused" as EventId, check } },
  });
  expect(back.events.map((e) => e.type)).toEqual(["place.returned"]);
  let waiting = back.state;
  for (const time of [5000n, 9000n]) {
    const next = advance(waiting, time);
    expect(
      next.events.filter((e) => e.type.startsWith("place.") || e.type.startsWith("resident.")),
    ).toEqual([]);
    waiting = next.state;
  }
  const incoming = step(
    refused.state,
    "place.depart",
    { objectId: "porter", toSpaceId: "zone", reason: "Coming inside." },
    { otherRooms: [{ placeId: "inside", spaceId: "zone", frameId: GROUND }] },
  );
  const traffic = incoming.events.find((e) => e.type === "place.departed");
  if (traffic?.type !== "place.departed") throw new Error("expected porter departure");
  const arrival = { departureEventId: "porter" as EventId };
  const arrived = step(waiting, "place.arrive", arrival, {
    crossing: { ...arrival, departedAt: traffic.simulationTime, departure: traffic.payload },
  });
  expect(
    advance(arrived.state, 10000n).events.filter((e) => e.type === "place.departed"),
  ).toMatchObject([{ simulationTime: 10000n, payload: { objectId: "courier" } }]);
});

it("calls the bell back to the yard where the courier first took it", async () => {
  const { map, state } = await walk();
  const visitors = ["ada", "bob"].map((personaId, i) => ({
    personaId,
    principalId: personaId,
    worldMembershipId: "member",
    spaceId: "zone",
    turn: i + 1,
    placedBy: personaId,
    discoveries: [],
    crossings: [],
  }));
  const held = recordHolder(createWorldState({ ...state, visitors } as never), "bell" as ObjectId, {
    kind: "persona",
    personaId: "ada" as WorldPersonaId,
  });
  const decision = decideRecall(
    map as never,
    held,
    { ...held.visitors![1]!, spaceId: "zone" as SpaceId, senses: emptyVisitorSenses },
    [],
    "bell",
  );
  expect(decision.ok && decision.state.entities.find((e) => e.objectId === "bell")?.spaceId).toBe(
    "yard",
  );
});
