// test-tier: 0
// test-seconds: 1
// test-claim: Burnout leaves dry inert ash, spills belongings, frees holds and puts out the light.
import type { EventId, ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import { createWorldState, findEntity, type WorldState, withoutThing } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { decideVisitorAction, executeWorldKernel, LiveWorld } from "../src/index.js";
import { visitorsOf } from "../src/visitor/bodies.js";
import { decideDamage } from "../src/visitor/damage.js";
import { visitorUseLimit } from "../src/visitor/effects.js";
import { decideVisitorElement } from "../src/visitor/families/elements.js";
import { examineThing } from "../src/visitor/families/examining.js";
import { decideFastening } from "../src/visitor/families/fastening.js";
import { decideVisitorSense } from "../src/visitor/families/sensing.js";
import { decideReading } from "../src/visitor/know-how.js";
import { emptyVisitorSenses } from "../src/visitor/knowledge.js";
import { visitorDark } from "../src/visitor/light.js";
import { thingMass } from "../src/visitor/loads.js";
import { decideVisitorMobility } from "../src/visitor/mobility.js";
import type { InstalledMap } from "../src/visitor/possessions.js";
import { decideRestore, replayRestore } from "../src/visitor/restore.js";
import { lookAsVisitor } from "../src/visitor/scene.js";
import { initialWorldElements } from "../src/world/elements.js";
import { advanceInput, environmentWorld, GOLDEN_SPEC } from "./environment.scenario.js";

const personaId = "ann" as WorldPersonaId,
  spaceId = "zone" as SpaceId;
const visitor = {
  personaId,
  spaceId,
  senses: emptyVisitorSenses,
  roles: [],
  presentPersonas: [personaId],
};
const holder = { kind: "persona", personaId } as const;
const box = "box" as ObjectId,
  coin = "coin" as ObjectId,
  hammer = "hammer" as ObjectId;
const names = ["page", box, coin, hammer, "jug", "board", "brace", "post"];
const named = (id: string) => ({ id, name: id, description: "Painted " + id });
const fuel = ["page", box, "board", "brace"];
const facts = names.flatMap((subject) =>
  Object.entries(
    fuel.includes(subject)
      ? {
          mass: 5000,
          material: "wood",
          size: "armful",
          heat: "burning",
          wetness: "damp",
          capacity: 3,
          writing: "Lost words",
        }
      : subject === "jug"
        ? { capacity: 2, holds: "water", amount: 2 }
        : { mass: 4000, material: "iron" },
  ).map(([fact, value]) => ({ subject, fact, value, status: "confirmed" })),
);
const tie = { id: "chain", objectId: "post", to: box, fastened: true };
const policy: InstalledMap = {
  entrySpaceId: spaceId,
  spaceDefinitions: [{ id: spaceId, parent: null, version: 1 }],
  spaces: [
    { ...named(spaceId), exits: [{ name: "out", to: "yard" }] },
    { ...named("yard"), exits: [] },
  ],
  entities: names.map((id) => ({
    ...named(id),
    ...(id === box && { light: { flame: true, heat: true } }),
    toolUses: ["open"],
    targetUses: ["open"],
    visitorUses: ["open"],
  })),
  facts,
  consent: true,
  knowHow: [{ id: "craft", name: "Craft", opens: [], readIn: [box] }],
  fastenings: [{ ...tie, on: { entityId: tie.objectId }, kind: "chain", withstands: 1 }],
  mobility: {
    acceptsGifts: [],
    archetypes: [{ id: "reference.weather", mobility: "world", container: { open: true } }],
    bindings: [
      {
        scopeType: "world",
        scopeId: "world",
        policyId: "carry",
        policyVersion: "1",
        rules: { pickup: "allow", moveWithinSpace: "allow", placeInContainer: "allow" },
      },
    ],
  },
};
const current = (state: WorldState, ...ids: string[]) => ({
  state,
  possessions: ids.map((id) => ({ objectId: id as ObjectId, holder })),
});
const pick = (state: WorldState, id: string) =>
  decideVisitorMobility(policy, current(state), visitor, {
    kind: "pickup",
    objectId: id as ObjectId,
  });
async function burn() {
  const base = await environmentWorld({
    ...GOLDEN_SPEC,
    actors: names.map((id) => [id, null]),
    segments: [[24000, 0, "mild"]],
  });
  const behavior = base.template.pack.pack.policy;
  const elements = initialWorldElements(
    {
      entities: policy.entities,
      fire: true,
      facts,
      amounts: { schemaVersion: 1, kinds: [], materials: [{ id: "wood", element: "tinder" }] },
    },
    0n,
    behavior.decisionIntervalMs,
    undefined,
    [tie],
  )!;
  const entities = base.state.entities.map(({ actor: needs, ...thing }) => ({
    ...thing,
    physics: {
      movable: true,
      mass: 5000,
      material: "wood",
      shape: "box" as const,
      breakable: true,
    },
    containment: {
      kind: "object" as const,
      capacity: 2,
      ...((thing.objectId === coin || thing.objectId === "page") && { containerId: box }),
    },
    ...(thing.objectId === coin && {
      ownership: { owner: holder, by: "claim" as const, since: base.state.simulationTime },
    }),
    ...(thing.objectId === box && { burning: true as const }),
  }));
  const state = createWorldState({
    ...base.state,
    entities,
    elements,
    fastenings: {
      latches: {},
      braces: [{ spaceId, objectId: "brace", exit: "out" }],
      bars: [{ spaceId, objectId: "board", targetId: hammer }],
    },
  });
  const live = LiveWorld.from(state);
  const input = advanceInput(
    { ...base, state, schedules: [] },
    "fire",
    behavior.decisionIntervalMs,
  );
  const result = executeWorldKernel(
    { ...input, partition: { ...input.partition, state: live.current } },
    { mode: "production", live },
  );
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  const replay = LiveWorld.from(state);
  for (const event of result.result.events) replay.replay(event);
  expect(replay.state).toEqual(live.state);
  return { before: state, after: live.state, behavior };
}

it("ash has its own weight and appearance and cannot serve its former purposes", async () => {
  const { before, after, behavior } = await burn();
  expect(before.elements?.things[box]?.wetness).toBe("damp");
  expect(thingMass(policy, after, box)).toBe(50);
  expect(after.elements?.things[box]).toEqual({ ash: true, heat: "charred", wetness: "dry" });
  expect(lookAsVisitor(policy, spaceId, after, [], "public")).toMatchObject({
    entities: expect.arrayContaining([
      expect.objectContaining({ id: box, description: "It has burned to dry ash." }),
    ]),
  });
  expect(examineThing(policy, current(after), visitor, box)).toMatchObject({
    examined: {
      text: expect.stringContaining("burned to dry ash"),
      facts: expect.not.arrayContaining([expect.objectContaining({ fact: "writing" })]),
    },
  });
  expect(decideReading(policy, before, holder, box).ok).toBe(true);
  expect(decideReading(policy, after, holder, box)).toMatchObject({ code: "nothing-to-learn" });
  const use = (state: WorldState) =>
    visitorUseLimit(policy, current(state, box), visitor, {
      toolId: box,
      targetId: "jug" as ObjectId,
      use: "open",
    });
  expect(use(before).ok).toBe(true);
  expect(use(after)).toMatchObject({ code: "unusable" });
  expect(
    decideDamage(
      policy,
      current(after, hammer),
      visitor,
      { kind: "hit", toolId: hammer, targetId: box },
      "hit" as EventId,
    ),
  ).toMatchObject({ code: "target-unreachable" });
  expect(
    decideVisitorMobility(policy, current(after, coin), visitor, {
      kind: "placeInContainer",
      objectId: coin,
      containerId: box,
    }),
  ).toMatchObject({ code: "inaccessible" });
  const held = current(after, box);
  expect(
    decideFastening(policy, held, visitor, { kind: "brace", objectId: box, exit: "out" }),
  ).toMatchObject({ code: "unavailable" });
  expect(
    decideFastening(policy, held, visitor, { kind: "bar", objectId: box, targetId: hammer }),
  ).toMatchObject({ code: "unavailable" });
  const poured = decideVisitorElement(behavior, policy, current(after, "jug"), visitor, {
    kind: "pour",
    objectId: "jug",
    into: box,
  });
  if (!poured.ok) throw new Error(poured.reason);
  expect(poured.state.elements.things[box]?.amount).toBeUndefined();
  expect(poured.state.elements.spilled).toContainEqual({ spaceId, substance: "water", amount: 2 });
});

it("spills the player's coin loose for pickup where the box burned", async () => {
  const { before, after } = await burn();
  expect(pick(before, coin).ok).toBe(false);
  expect(after.elements?.things.page?.ash).toBe(true);
  expect(findEntity(after.entities, "page")?.containment).toEqual({ kind: "object", capacity: 2 });
  const loose = findEntity(after.entities, coin)!;
  expect(loose.containment?.containerId).toBeUndefined();
  expect(loose.pose).toEqual(findEntity(before.entities, box)?.pose);
  expect(loose.ownership?.owner).toEqual(holder);
  expect(pick(after, coin)).toMatchObject({ ok: true, possessions: [{ objectId: coin, holder }] });
});

it("releases the passage, barred thing and both ends of a lost tie", async () => {
  const { before, after } = await burn();
  const walk = (state: WorldState) =>
    decideVisitorAction(policy, spaceId, { kind: "move", exit: "out" }, { ...visitor, state });
  expect(walk(before)).toMatchObject({ code: "fastened" });
  expect(walk(after).ok).toBe(true);
  expect(pick(before, "post")).toMatchObject({ code: "fastened" });
  expect(after.fastenings).toMatchObject({ bars: [], braces: [], latches: { chain: "broken" } });
  expect(pick(after, "post").ok).toBe(true);
  expect(pick(after, hammer).ok).toBe(true);
  const { elements, fastenings, ...plain } = before;
  const hit = (state: WorldState, cause: string) => {
    const blow = decideDamage(
      policy,
      current(state, hammer),
      visitor,
      { kind: "hit", toolId: hammer, targetId: box },
      cause as EventId,
    );
    if (!blow.ok) throw new Error(blow.reason);
    return blow;
  };
  const cracked = hit(plain, "first");
  const smashed = hit(cracked.state, "second");
  expect(pick(smashed.state, "post").ok).toBe(true);
  const back = decideRestore(
    policy,
    smashed,
    personaId,
    box,
    "return" as EventId,
    smashed.effects.losses![0],
  );
  if (!back.ok) throw new Error(back.reason);
  expect(pick(replayRestore(smashed.state, back.effect), "post").ok).toBe(true);
  for (const [gone, left] of [
    [box, "post"],
    ["post", box],
  ] as const) {
    expect(pick(withoutThing(before, gone as ObjectId), left).ok).toBe(true);
    const broken = createWorldState({
      ...before,
      entities: before.entities.map((e) =>
        e.objectId === gone ? { ...e, useCondition: { broken: true } } : e,
      ),
    });
    expect(pick(broken, left).ok).toBe(true);
    for (const source of [plain, broken]) {
      const remote = LiveWorld.from(
        createWorldState({
          ...source,
          entities: source.entities.map((e) =>
            e.objectId === gone ? { ...e, spaceId: "yard" as SpaceId } : e,
          ),
        }),
      );
      const place = remote.place({ spaces: [spaceId], fastenings: policy.fastenings });
      expect(pick(place.state, left).ok).toBe(source === broken);
      place.release();
    }
  }
});

it("lamp burnout leaves the room dark and prevents relighting", async () => {
  const { before, after } = await burn();
  const dark = { ...policy, spaces: policy.spaces.map((s) => ({ ...s, dark: true })) };
  const senses = { ...emptyVisitorSenses, burning: visitorsOf(before).burning() };
  expect(visitorDark(dark, spaceId, before, senses)).toBe(false);
  expect(visitorsOf(after).burning()).toEqual([]);
  expect(visitorDark(dark, spaceId, after, senses)).toBe(true);
  expect(
    decideVisitorSense(policy, current(after), visitor, { kind: "light", target: box }),
  ).toMatchObject({ code: "not-light" });
});
