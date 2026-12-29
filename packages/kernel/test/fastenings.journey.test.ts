// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 1
// test-claim: A parsed latch, keyed lid and barred passage obey the same sides, keys and brace resistance through successive acts.
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  createWorldState,
  reduceWorldEvent,
  type WorldEvent,
  type WorldState,
  withoutThing,
} from "@clockgrove/domain";
import { parseVisitorPolicy, VISITOR_POLICY_TYPE } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import {
  changeFastening,
  decideVisitorAction,
  doorHold,
  emptyVisitorSenses,
  type FasteningState,
  forceFastening,
  holdsFast,
  passageHeld,
  spokenFastenings,
  thingFasteningHold,
  type VisitorMap,
} from "../src/index.js";
import { executeWorldKernel } from "../src/world.js";
import { containmentFixture, containmentInput, fixturePayload } from "./containment.scenario.js";

it("opens a latch from inside and a lid by key, then forces a braced bar from outside", () => {
  const named = (id: string) => ({ id, name: id, description: id });
  const { spaces, game } = parseVisitorPolicy({
    type: VISITOR_POLICY_TYPE,
    schemaVersion: 1,
    entrySpaceId: "yard",
    spaces: [
      { ...named("yard"), exits: [{ name: "in", to: "hall" }] },
      {
        ...named("hall"),
        exits: [
          { name: "out", to: "yard" },
          { name: "up", to: "loft" },
        ],
      },
      { ...named("loft"), exits: [{ name: "down", to: "hall" }] },
    ],
    entities: ["chest", "key", "chair"].map(named),
    game: {
      fastenings: [
        { id: "gate", kind: "latch", on: { spaceId: "yard", exit: "in" }, withstands: 15 },
        { id: "lid", kind: "lock", on: { entityId: "chest" }, keyId: "key", withstands: 50 },
        { id: "hatch", kind: "bar", on: { spaceId: "loft", exit: "down" }, withstands: 20 },
      ],
    },
  });
  const fastenings = game!.fastenings!;
  let state: FasteningState = {};
  const door = (spaceId: string, exit: string) =>
    doorHold(fastenings, spaces, { ...state, spaceId }, exit)!;
  const hand = { carries: () => false, liesHere: () => true };
  expect(changeFastening(door("hall", "out"), "unfasten", hand)).toEqual({
    ok: false,
    code: "fastened",
  });
  const opened = changeFastening(door("yard", "in"), "unfasten", hand);
  expect(opened).toEqual({ ok: true, by: "hand", fasteningId: "gate", condition: "open" });
  if (!opened.ok) throw new Error(opened.code);
  state = { latches: { [opened.fasteningId]: opened.condition } };
  expect(holdsFast(door("hall", "out"))).toBe(false);
  const lid = thingFasteningHold(fastenings, state, "chest")!;
  expect(changeFastening(lid, "unfasten", hand)).toEqual({ ok: false, code: "fastened" });
  expect(changeFastening(lid, "unfasten", { ...hand, carries: (id) => id === "key" })).toEqual({
    ok: true,
    by: "key",
    fasteningId: "lid",
    condition: "open",
  });
  const chair = { objectId: "chair", spaceId: "loft", exit: "down" };
  state = { ...state, braces: [chair] };
  const facts = [{ subject: "chair", fact: "mass", value: 25000 }];
  const hatch = door("hall", "up");
  expect(changeFastening(hatch, "unfasten", hand)).toEqual({ ok: false, code: "fastened" });
  expect(forceFastening(door("loft", "down"), facts, true)).toEqual({
    ok: false,
    code: "fastened",
  });
  // 20 kgf bar plus 20 kgf from the chair exactly matches an ordinary push.
  expect(forceFastening(hatch, facts, false)).toEqual({ ok: false, code: "fastened" });
  expect(forceFastening(hatch, facts, true)).toEqual({
    ok: true,
    fasteningId: "hatch",
    displaced: [chair],
  });
});

it("clears both faces when a brace is put away, fetched, lifted or retired and stays clear on return", async () => {
  const base = await containmentFixture();
  const { spatial, ...thing } = fixturePayload(base, "chair").object;
  const spaceId = spatial.spaceId;
  const chair = { objectId: "chair", spaceId, exit: "out" };
  const other = { objectId: "bench", spaceId: "elsewhere", exit: "back" };
  const world = createWorldState({
    ...base.partition.state,
    entities: ["ada", "ben", "chair"].map((objectId) => ({
      ...thing,
      ...spatial,
      objectId,
      ...(objectId !== "chair" && { conversationMode: "cognitive" }),
    })),
    fastenings: { latches: {}, braces: [chair, other] },
  } as unknown as WorldState);
  const room = (id: string, name: string, to: string) => ({
    id,
    name: id,
    description: id,
    exits: [{ name, to }],
  });
  const policy = { spaces: [room(spaceId, "out", "yard"), room("yard", "in", spaceId)] };
  const held = (state: WorldState) => [
    passageHeld(policy, state, spaceId, "out"),
    passageHeld(policy, state, "yard", "in"),
  ];
  expect(held(world)).toEqual([true, true]);
  const yard = decodeOpaqueId("yard", "SpaceId");
  const damaged = world.entities.map((entity) =>
    entity.objectId === "chair" ? { ...entity, damage: { cause: "hit", mass: 10000 } } : entity,
  );
  expect(
    decideVisitorAction(
      {
        ...policy,
        entrySpaceId: yard,
        entities: [],
        bodySenses: ["touch"],
        facts: [
          { subject: "chair", fact: "material", value: "wood" },
          { subject: "chair", fact: "mass", value: 50000 },
        ],
      },
      yard,
      { kind: "move", exit: "in" },
      {
        state: { ...world, entities: damaged },
        personaId: decodeOpaqueId("ada", "WorldPersonaId"),
        senses: emptyVisitorSenses,
      },
    ),
  ).toEqual({
    ok: false,
    code: "fastened",
    reason:
      "The way in will not give. Something set against the far side holds it shut. It gives a little when you lean on it; force might break it.",
  });
  const act = (state: WorldState, type: string) => {
    const payload = type === "object.retire" ? { disposition: "discard" } : { containerId: "ada" };
    const command = containmentInput(
      { ...base, partition: { ...base.partition, state, revision: state.revision } },
      type,
      { schemaVersion: 1, objectId: "chair", ...payload },
      type,
    );
    const result = executeWorldKernel(command, { mode: "test" });
    if (!result.ok) throw new Error(result.error.path);
    return result.result;
  };
  const put = act(world, "containment.put");
  const stop = { spaceId, frameId: spatial.pose.frameId, takesMs: 1n };
  const order = {
    orderId: "errand",
    personaId: "guest",
    characterId: "ada",
    carrierId: "ada",
    task: { kind: "take", objectId: "chair" },
    word: "return",
    givenAt: world.simulationTime,
    out: [stop],
    back: [stop],
    runners: [],
    stage: "out",
    reached: 1,
    nextAt: world.simulationTime,
    carried: [],
    inside: [],
  };
  const reduce = (state: WorldState, type: string, payload: object) =>
    reduceWorldEvent(state, { ...put.events[0], type, payload } as WorldEvent);
  const fetched = reduce({ ...world, orders: [order] } as unknown as WorldState, "order.tried", {
    orderId: "errand",
    objectId: "ada",
    spaceId,
    targetId: "chair",
    result: "done",
    carrierId: "ada",
    nextAt: world.simulationTime + 1n,
    fetched: "chair",
  });
  const by = { kind: "character", objectId: "ada" };
  const person = { kind: "character", objectId: "ben" };
  const asked = reduce(world, "lift.asked", { objectId: "chair", people: 2, by, person });
  expect(held(asked)).toEqual([true, true]);
  const lifted = reduce(asked, "lift.answered", {
    objectId: "chair",
    person,
    agreed: true,
    others: [by],
  });
  for (const state of [
    put.state,
    act(put.state, "containment.remove").state,
    fetched,
    lifted,
    act(world, "object.retire").state,
    withoutThing(world, world.entities.find((entity) => entity.objectId === "chair")!.objectId),
  ]) {
    expect(state.fastenings?.braces).toEqual([other]);
    expect(held(state)).toEqual([false, false]);
  }
});

it("feels a weak lock by touch but tells a hearing-only walker nothing about it", async () => {
  const state = (await containmentFixture()).partition.state;
  const visitor = {
    state,
    senses: emptyVisitorSenses,
    personaId: decodeOpaqueId("ada", "WorldPersonaId"),
  };
  const hall = decodeOpaqueId("hall", "SpaceId");
  const walk = (bodySenses: NonNullable<VisitorMap["bodySenses"]>) =>
    decideVisitorAction(
      {
        entrySpaceId: hall,
        bodySenses,
        entities: [],
        spaces: [
          { id: hall, name: "Hall", description: "A hall.", exits: [{ name: "out", to: "yard" }] },
        ],
        fastenings: [
          {
            id: "gate",
            kind: "lock",
            on: { spaceId: hall, exit: "out" },
            keyId: "hidden",
            fastened: true,
            withstands: 15,
          },
        ],
      },
      hall,
      { kind: "move", exit: "out" },
      visitor,
    );
  expect(walk(["touch"])).toEqual({
    ok: false,
    code: "fastened",
    reason:
      "The way out will not give: a lock holds it. You feel a keyhole. It gives a little when you lean on it; force might break it.",
  });
  expect(walk(["hearing"])).toEqual({
    ok: false,
    code: "fastened",
    reason: "That way is held shut.",
  });
});

it("parses a living spoken fastening and opens the way only within earshot", async () => {
  const named = (id: string) => ({ id, name: id, description: id });
  const lock = { id: "gate", kind: "lock", on: { spaceId: "hall", exit: "out" }, withstands: 20 };
  const parse = (more: object) =>
    parseVisitorPolicy({
      type: VISITOR_POLICY_TYPE,
      schemaVersion: 1,
      entrySpaceId: "hall",
      spaces: [
        { ...named("hall"), exits: [{ name: "out", to: "yard" }] },
        { ...named("yard"), exits: [{ name: "in", to: "hall" }] },
        { ...named("loft"), exits: [{ name: "down", to: "hall" }] },
      ],
      entities: [],
      fastenings: [{ ...lock, ...more }],
    });
  expect(() => parse({ allowWhisper: true })).toThrow();
  const policy = parse({ word: "Silver morning", allowWhisper: true });
  const state = (await containmentFixture()).partition.state;
  const hall = decodeOpaqueId("hall", "SpaceId");
  const blocked = decideVisitorAction(
    policy,
    hall,
    { kind: "move", exit: "out" },
    { state, senses: emptyVisitorSenses, personaId: decodeOpaqueId("ada", "WorldPersonaId") },
  );
  expect(blocked).toMatchObject({ ok: false, code: "fastened" });
  expect(JSON.stringify(blocked).toLowerCase()).not.toContain("silver");
  const say = (room: string) =>
    spokenFastenings(policy, state, room, { kind: "say", text: "Silver morning" });
  expect(say("loft")).toBeUndefined();
  expect(say("hall")).toEqual({ type: "fastenings.opened", payload: { ids: ["gate"] } });
  expect(say("yard")).toEqual(say("hall"));
  expect(policy.fastenings?.[0]?.allowWhisper).toBe(true);
});
