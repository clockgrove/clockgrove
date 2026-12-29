// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 1
// test-claim: Visitors identify holds by perception, learn why an attempt failed and can stow a tied thing without carrying it away.
import type { ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import {
  afterFastening,
  decideFastening,
  decideLiftAsk,
  decideVisitorAction,
  decideVisitorMobility,
  decideVisitorUse,
  emptyVisitorSenses,
  lookAsVisitor,
  type MobilityState,
  resolveVisitorTarget,
} from "../src/index.js";
import { mover, spatialFixture } from "./spatial.scenario.js";

const zone = "zone" as SpaceId;
const personaId = "ada" as WorldPersonaId;
const person = { kind: "persona", personaId } as const;
const visitor = {
  personaId,
  spaceId: zone,
  roles: [],
  presentPersonas: [personaId],
  senses: emptyVisitorSenses,
};
const id = (s: string) => s as ObjectId;
const names = {
  chest: "sea chest",
  post: "oak post",
  chain: "bell",
  board: "pine plank",
  chair: "red chair",
  rag: "rug",
  key: "brass key",
  box: "case",
  stone: "stone",
};
const policy = {
  entrySpaceId: zone,
  carrying: true,
  spaces: [
    { id: zone, name: "Hall", description: "Here.", exits: [{ name: "out", to: "yard" }] },
    { id: "yard", name: "Yard", description: "Outside.", exits: [{ name: "in", to: zone }] },
  ],
  spaceDefinitions: [{ id: zone, version: 1, parent: null }],
  entities: Object.entries(names).map(([id, name]) => ({
    id,
    name,
    description: name,
    ...(id === "key" && { toolUses: ["open"] as const }),
    ...(id === "chest" && { targetUses: ["open"] as const, visitorUses: ["open"] as const }),
  })),
  mobility: {
    bindings: [
      {
        policyId: "carry",
        policyVersion: "1",
        scopeType: "world",
        scopeId: "fixture",
        rules: {
          moveWithinSpace: "allow",
          pickup: "allow",
          drop: "allow",
          placeInContainer: "allow",
          removeFromContainer: "allow",
        },
      },
    ],
    acceptsGifts: [],
    archetypes: [
      { id: "fixture.object", mobility: "world" },
      { id: "box", mobility: "world", container: { open: true } },
    ],
  },
  facts: Object.keys(names).map((subject) => ({
    subject,
    fact: "size",
    value: ["board", "chest", "rag"].includes(subject) ? "armful" : "hand",
  })),
  fastenings: [
    {
      id: "gate",
      kind: "latch",
      on: { spaceId: "yard", exit: "in" },
      fastened: true,
      withstands: 90,
    },
    {
      id: "tie",
      kind: "chain",
      on: { entityId: "chain" },
      to: "post",
      keyId: "key",
      fastened: true,
      withstands: 90,
    },
    {
      id: "lid",
      kind: "lock",
      on: { entityId: "box" },
      keyId: "key",
      sealed: true,
      fastened: true,
      withstands: 90,
    },
    {
      id: "spell",
      kind: "lock",
      on: { entityId: "stone" },
      word: "private phrase",
      fastened: false,
      withstands: 90,
    },
  ],
} as const;
async function room() {
  const base = await spatialFixture(
    Object.keys(names).map((key) =>
      mover(key, [0n, 0n], {
        archetypeId: ["box", "chest"].includes(key) ? "box@1" : "fixture.object@1",
        containment: { kind: "object", capacity: 3 },
        physics: {
          movable: true,
          mass: 320,
          material: key === "rag" ? "cloth" : "oak",
          shape: "sphere",
          breakable: false,
        },
      }),
    ),
  );
  return { state: base.partition.state, possessions: [] } as MobilityState;
}
const bar = { kind: "bar", objectId: "board", targetId: "chest" } as const;
const put = { kind: "placeInContainer", objectId: id("chain"), containerId: id("chest") } as const;
const hidden = {
  ...policy,
  entities: policy.entities.map((item) =>
    ["chair", "board", "post"].includes(item.id) ? { ...item, discoverBy: "touch" as const } : item,
  ),
};
async function blocked() {
  const current = await room();
  const result = decideFastening(policy, current, visitor, bar);
  if (!result.ok || !result.change) throw Error("bar failed");
  return { ...current, state: afterFastening(current.state, result.change) };
}
it("names visible holds and masks their unseen ends on looks and moves", async () => {
  const current = await blocked();
  const state = afterFastening(current.state, {
    tipped: { objectId: "chair", spaceId: zone, exit: "out" },
  });
  for (const [map, chair, post, board] of [
    [policy, "Red chair", "oak post", "pine plank"],
    [hidden, "Something", "something", "something"],
  ] as const) {
    const look = lookAsVisitor(map, zone, state, [], visitor);
    if (!look.ok) throw Error(look.reason);
    expect(look.description).toBe(
      `Here. A latch holds the way out shut. ${chair} braces the way out.`,
    );
    expect(look.entities.find((e) => e.id === "chain")?.description).toBe(
      `bell A chain holds bell to ${post}.`,
    );
    expect(look.entities.find((e) => e.id === "chest")?.description).toBe(
      `sea chest It is barred by ${board}.`,
    );
    expect(
      decideFastening(map, { state, possessions: [] }, visitor, { kind: "force", target: "out" }),
    ).toMatchObject({
      outcome: "held",
      explanation: expect.stringContaining(`${chair} is set against it`),
    });
    expect(
      decideFastening(map, { state, possessions: [] }, visitor, {
        kind: "unfasten",
        target: "chest",
      }),
    ).toMatchObject({ reason: `It is barred by ${board}. Move the bar first.` });
    expect(
      decideVisitorMobility(map, { state, possessions: [] }, visitor, {
        kind: "pickup",
        objectId: id("chain"),
      }),
    ).toMatchObject({ reason: `A chain holds it to ${post}.` });
    expect(
      decideVisitorAction(map, zone, { kind: "move", exit: "out" }, { ...visitor, state }),
    ).toMatchObject({
      reason: `The way out will not give: a latch holds it. ${chair} is set against it; take it away first. It is fastened from the other side.`,
    });
  }
});
it("explains a stopped lift, opening, insertion and withdrawal without exposing a hidden chest", async () => {
  const current = await room();
  const lift = decideLiftAsk(
    policy,
    current,
    { ...visitor, person },
    id("chain"),
    { kind: "persona", personaId: "ben" as WorldPersonaId },
    undefined,
  );
  expect(lift).toMatchObject({ ok: false, reason: "A chain holds it to oak post." });
  const stowed = decideVisitorMobility(policy, current, visitor, { ...put, objectId: id("key") });
  if (!stowed.ok) throw Error(stowed.reason);
  const barred = decideFastening(policy, stowed, visitor, bar);
  if (!barred.ok || !barred.change) throw Error("bar failed");
  const shut = { ...stowed, state: afterFastening(stowed.state, barred.change) };
  const reason = "Open sea chest first. It is barred by pine plank. Move the bar first.";
  expect(decideVisitorMobility(policy, shut, visitor, put)).toMatchObject({ reason });
  expect(
    decideVisitorMobility(policy, shut, visitor, {
      ...put,
      kind: "removeFromContainer",
      objectId: id("key"),
    }),
  ).toMatchObject({ reason });
  const senses = {
    ...emptyVisitorSenses,
    discoveries: [{ kind: "discovered" as const, personaId, objectId: id("key") }],
  };
  const ada = { ...visitor, senses };
  const ben = { ...visitor, personaId: "ben" as WorldPersonaId, senses };
  for (const target of ["key", "brass key", "missing key"]) {
    expect(resolveVisitorTarget(policy, shut, ben, target)).toEqual({
      ok: false,
      code: "unknown-target",
      reason: "Try listening or feeling around here.",
    });
  }
  expect(resolveVisitorTarget(policy, shut, ada, "key")).toMatchObject({ ok: false, reason });
  expect(resolveVisitorTarget(policy, shut, ada, "brass key")).toMatchObject({ ok: false, reason });
  const unseen = {
    ...policy,
    entities: policy.entities.map((item) =>
      item.id === "chest" ? { ...item, discoverBy: "touch" as const } : item,
    ),
  };
  expect(resolveVisitorTarget(unseen, shut, ada, "key")).toMatchObject({
    reason: "Open something first.",
  });
  expect(
    decideVisitorUse(policy, await blocked(), visitor, {
      use: "open",
      toolId: id("key"),
      targetId: id("chest"),
    }),
  ).toMatchObject({ reason: "It is barred by pine plank. Move the bar first." });
});
it("gives perceptible opening clues and records what resisted a push", async () => {
  const current = await room();
  const act = (kind: "fasten" | "unfasten" | "force", target: string) =>
    decideFastening(policy, current, visitor, { kind, target });
  expect(
    decideFastening({ ...policy, bodySenses: ["touch"] }, current, visitor, {
      kind: "unfasten",
      target: "chain",
    }),
  ).toMatchObject({
    reason: expect.stringContaining("a chain holds it to something. You feel a keyhole."),
  });
  expect(act("unfasten", "chain")).toMatchObject({
    reason: expect.stringContaining("a chain holds it to oak post. You see a keyhole."),
  });
  expect(act("unfasten", "out")).toMatchObject({
    reason: expect.stringContaining("fastened from the other side"),
  });
  expect(act("fasten", "stone")).toMatchObject({
    reason: "Letters are cut around it, as if it waits for a word.",
  });
  expect(act("force", "box")).toMatchObject({
    outcome: "held",
    explanation:
      "It will not give: a lock holds it. You see a keyhole. Nothing but its own key will open it.",
  });
  expect(act("force", "out")).toMatchObject({
    outcome: "held",
    explanation: expect.stringContaining("a latch holds it"),
  });
});
it("distinguishes bar size, material, placement, reach and target", async () => {
  const current = await room();
  const check = (objectId: string, targetId = "chest") =>
    decideFastening(policy, current, visitor, { ...bar, objectId, targetId });
  expect(check("key")).toMatchObject({ reason: "That is too small to serve as a bar." });
  expect(check("rag")).toMatchObject({ reason: "That is too soft to serve as a bar." });
  expect(check("away")).toMatchObject({ reason: "That is out of reach." });
  expect(check("board", "key")).toMatchObject({ reason: "There is nothing there to bar." });
  const inside = decideVisitorMobility(policy, current, visitor, { ...put, objectId: id("key") });
  if (!inside.ok) throw Error(inside.reason);
  expect(decideFastening(policy, inside, visitor, { ...bar, objectId: "key" })).toMatchObject({
    reason: "That is inside something. Take it out first.",
  });
});
it("stows a tied bell but cannot carry it away in the chest", async () => {
  const current = await room();
  const { carrying, ...simple } = policy;
  expect(decideVisitorMobility(simple, current, visitor, put)).toMatchObject({ ok: true });
  const tight = {
    ...policy,
    facts: policy.facts.map((f) => (f.subject === "chest" ? { ...f, value: "hand" } : f)),
  };
  expect(decideVisitorMobility(tight, current, visitor, put)).toMatchObject({
    code: "does-not-fit",
  });
  const stowed = decideVisitorMobility(policy, current, visitor, put);
  if (!stowed.ok) throw Error(stowed.reason);
  expect(stowed.state.entities.find((e) => e.objectId === "chain")?.containment?.containerId).toBe(
    "chest",
  );
  const lift = { kind: "pickup", objectId: id("chest") } as const;
  expect(decideVisitorMobility(policy, stowed, visitor, lift)).toMatchObject({
    reason: "A chain holds it to oak post.",
  });
  const carried = decideVisitorMobility(policy, current, visitor, lift);
  if (!carried.ok) throw Error(carried.reason);
  expect(decideVisitorMobility(policy, carried, visitor, put)).toMatchObject({
    reason: "A chain holds it to oak post.",
  });
});
