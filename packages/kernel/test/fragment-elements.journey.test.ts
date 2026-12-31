// test-tier: 0
// test-seconds: 1
// test-claim: Breakage, use and return transfer live material and placement exactly once across exposures.
import type { EventId, ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import {
  changeAmounts,
  createWorldState,
  reduceWorldEvent,
  type WorldState,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import { recordHolder } from "../src/visitor/bodies.js";
import { decideDamage, replayDamage } from "../src/visitor/damage.js";
import { decideVisitorElement } from "../src/visitor/families/elements.js";
import { decideVisitorUse } from "../src/visitor/families/using.js";
import { emptyVisitorSenses } from "../src/visitor/knowledge.js";
import { burningSpaces } from "../src/visitor/light.js";
import type { InstalledMap } from "../src/visitor/possessions.js";
import { decideRestore, replayRestore } from "../src/visitor/restore.js";
import { elementScene, initialWorldElements } from "../src/world/elements.js";
import { environmentWorld, GOLDEN_SPEC, runChain } from "./environment.scenario.js";

const personaId = "ann" as WorldPersonaId;
const visitor = {
  personaId,
  spaceId: "zone" as SpaceId,
  roles: [],
  senses: emptyVisitorSenses,
  presentPersonas: [personaId],
};
const hammer = "hammer" as ObjectId;
const jug = "jug" as ObjectId;
const pieces = ["jug.piece-1", "jug.piece-2", "jug.heap"];
const possessions = [{ objectId: hammer, holder: { kind: "persona" as const, personaId } }];
const describe = (id: string) => ({ id, name: id, description: id });
const facts = [hammer, jug].flatMap((subject) => [
  { subject, fact: "mass", value: 5000, status: "confirmed" },
  { subject, fact: "material", value: subject === jug ? "wood" : "iron", status: "confirmed" },
]);
const policy: InstalledMap = {
  entrySpaceId: "zone",
  spaces: [{ ...describe("zone"), exits: [] }],
  spaceDefinitions: [],
  entities: [
    { ...describe(hammer), light: { flame: true, heat: true }, toolUses: ["consume"] },
    { ...describe(jug), visitorUses: ["consume"], targetUses: ["consume"] },
  ],
  facts,
};
const live = (state: WorldState) => ({ state, possessions });
async function start(heat: string, rain = false) {
  const base = await environmentWorld({
    ...GOLDEN_SPEC,
    actors: [
      [hammer, null],
      [jug, null],
    ],
    phases: [["day", 0, "dim"]],
    segments: [[24000, rain ? 10000 : 0, "mild"]],
  });
  const elements = initialWorldElements(
    {
      entities: policy.entities,
      fire: true,
      elementClasses: [{ material: "wood", class: "wood" }],
      facts: [
        ...facts,
        ...Object.entries({
          heat,
          wetness: heat === "hot" ? "soaked" : "dry",
          capacity: 5,
          holds: "water",
          amount: 3,
        }).map(([fact, value]) => ({ subject: jug, fact, value, status: "confirmed" })),
      ],
    },
    0n,
    1000n,
  )!;
  const state = createWorldState({
    ...base.state,
    elements,
    entities: base.state.entities.map(({ actor: needs, ...t }) => ({
      ...t,
      containment: { kind: "object" as const, capacity: 1 },
      physics: {
        mass: 5000,
        material: t.objectId === jug ? "wood" : "iron",
        shape: "box" as const,
        movable: true,
        breakable: true,
      },
    })),
  });
  return { ...base, state, schedules: [] };
}
function impact(state: WorldState, event = "hit") {
  const result = decideDamage(
    policy,
    live(state),
    visitor,
    { kind: "hit", toolId: hammer, targetId: jug },
    event as EventId,
  );
  if (!result.ok) throw new Error(result.reason);
  expect(result.changes[0]?.pieces).toEqual(pieces);
  expect(replayDamage(state, state, result.effects)).toEqual(result.state);
  return { state: createWorldState(result.state), loss: result.effects.losses![0]! };
}
function smash(state: WorldState, event = "hit") {
  return impact(state, event).state;
}
function restore(state: WorldState, loss = state.breaks![0]) {
  const result = decideRestore(
    policy,
    live(state),
    "bo" as WorldPersonaId,
    jug,
    "return" as EventId,
    loss,
  );
  if (!result.ok) throw new Error(result.reason);
  expect(replayRestore(state, result.effect)).toEqual(result.state);
  return createWorldState(result.state);
}
it("inherits soaked heat and only the remaining wood intervals", async () => {
  const hot = smash((await start("hot")).state);
  for (const id of pieces)
    expect(hot.elements!.things[id]).toEqual({ wetness: "soaked", heat: "hot" });
  const base = await start("burning");
  const first = runChain(base, "first", 1000n).world;
  const state = smash(first.state);
  const next = runChain({ ...first, state }, "next", 2000n).world;
  const end = runChain(next, "end", 3000n);
  for (const id of pieces) {
    expect(state.elements!.things[id]).toEqual({ wetness: "dry", heat: "burning", burnt: 1 });
    expect(next.state.elements!.things[id]?.burnt).toBe(2);
    expect(end.world.state.elements!.things[id]?.ash).toBe(true);
  }
  expect(end.events.reduce(reduceWorldEvent, next.state)).toEqual(end.world.state);
});
it("spills on impact and last use without waiting or refilling", async () => {
  const { state } = await start("cold");
  const { state: broken, loss } = impact(state);
  const spill = [{ spaceId: "zone", substance: "water", amount: 3 }];
  expect(broken.elements!.spilled).toEqual(spill);
  expect(broken.elements!.fuels.some((f) => f.capacity)).toBe(false);
  const back = restore(broken, loss);
  expect(back.elements!.things).toEqual({
    hammer: { wetness: "dry", heat: "cold" },
    jug: { wetness: "dry", heat: "cold" },
  });
  expect(back.elements!.spilled).toEqual(spill);
  expect(back.elements!.fuels.find((f) => f.id === jug)?.capacity).toBe(5);
  const used = decideVisitorUse(policy, live(state), visitor, {
    toolId: hammer,
    targetId: jug,
    use: "consume",
  });
  if (!used.ok) throw new Error(used.reason);
  expect(used.state.elements!.spilled).toEqual(spill);
  expect(used.state.elements!.things.jug?.holds).toBeUndefined();
  const made = createWorldState({
    ...state,
    entities: state.entities.map((t) =>
      t.objectId === jug
        ? { ...t, made: true as const, resource: { kind: "vessel", quantity: 1 } }
        : t,
    ),
  });
  const spent = changeAmounts(made, {
    type: "amount.settled",
    payload: { objectId: jug, kind: "vessel", quantity: 1, short: 0, change: "use" },
  });
  expect(createWorldState(spent).elements).toMatchObject({
    spilled: spill,
    fuels: [{ id: hammer, material: "hard" }],
    things: { hammer: { wetness: "dry", heat: "cold" } },
  });
  expect(spent.entities.map((t) => t.objectId)).toEqual([hammer]);
});
it("keeps a consumed jug exposed until burnout or rain ends its light", async () => {
  for (const rain of [false, true]) {
    const base = await start("burning", rain);
    const used = decideVisitorUse(policy, live(base.state), visitor, {
      toolId: hammer,
      targetId: jug,
      use: "consume",
    });
    if (!used.ok) throw new Error(used.reason);
    const state = createWorldState(used.state);
    expect(burningSpaces(state, emptyVisitorSenses)).toEqual(["zone"]);
    const after = runChain({ ...base, state }, "exposure", rain ? 1000n : 3000n).world.state;
    expect(after.elements!.things.jug).toEqual(
      rain ? { heat: "charred", wetness: "damp" } : { heat: "charred", wetness: "dry", ash: true },
    );
    expect(burningSpaces(after, emptyVisitorSenses)).toEqual([]);
  }
});
it("attributes exposed pieces and returned fuel to their latest placement", async () => {
  const wet = await start("cold", true);
  const broken = smash(wet.state);
  const back = restore(broken);
  const scene = (s: WorldState) => elementScene(s, wet.template.pack.pack.policy);
  expect(scene(broken).placedBy(pieces[0]!)).toBe("persona:ann");
  expect(scene(back).placedBy(jug)).toBe("persona:bo");
  for (const state of [broken, back]) {
    const after = runChain({ ...wet, state }, "rain", 1000n).world.state;
    expect(Object.values(after.elements!.things).map((t) => t.wetness)).toEqual(
      state === back ? ["damp", "damp"] : ["damp", "damp", "damp", "damp"],
    );
  }
  const dry = await start("burning");
  const returned = restore(smash(dry.state));
  const lit = decideVisitorElement(
    dry.template.pack.pack.policy,
    policy,
    live(returned),
    { ...visitor, senses: { ...emptyVisitorSenses, burning: [hammer] } },
    { kind: "hold", objectId: hammer, targetId: jug },
  );
  if (!lit.ok) throw new Error(lit.reason);
  expect(lit.state.elements!.things.jug).toMatchObject({
    heat: "burning",
    by: "persona:ann",
    burnt: 0,
  });
  expect(
    runChain({ ...dry, state: lit.state }, "returned", 3000n).world.state.elements!.things.jug?.ash,
  ).toBe(true);
  const piece = pieces[0] as ObjectId;
  const held = recordHolder(smash(dry.state), piece, {
    kind: "persona",
    personaId: "cy" as WorldPersonaId,
  });
  const dropped = recordHolder(held, piece, null);
  expect(scene(dropped).where.get(piece)?.holder).toBeUndefined();
  const events = runChain({ ...dry, state: dropped }, "burn", 3000n).events;
  expect(
    events.flatMap((e) => (e.type === "elements.changed" ? e.payload.changes : [])),
  ).toContainEqual(
    expect.objectContaining({ kind: "burned", objectId: piece, setter: "persona:cy" }),
  );
});
it("rebreaks into fresh pieces after the old ones became ash", async () => {
  const base = await start("burning");
  const ash = runChain({ ...base, state: smash(base.state) }, "burn", 3000n).world.state;
  expect(ash.elements!.things["jug.heap"]?.ash).toBe(true);
  const back = restore(ash);
  expect(back.elements!.fuels.map((f) => f.id)).toEqual([hammer, jug]);
  const again = smash(back, "again");
  expect(again.elements!.fuels.map((f) => f.id)).toEqual([hammer, ...pieces]);
  for (const id of pieces)
    expect(again.elements!.things[id]).toEqual({ wetness: "dry", heat: "cold" });
  expect(again.elements!.spilled).toEqual([{ spaceId: "zone", substance: "water", amount: 3 }]);
  expect(again.breaks?.map((b) => b.cause)).toEqual(["again"]);
});
