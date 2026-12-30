// test-tier: 0
// test-seconds: 1
// test-claim: The history of a thing tells what residents, weather, use and fire did to it, to a witness only what they saw, and an exact ID or issued handle never finds a namesake.
import { encodeCanonicalNode } from "@clockgrove/contracts";
import { createWorldState } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { mover, spatialFixture } from "../../../packages/kernel/test/spatial.scenario.js";
import { DamageHistory } from "../src/damage-history.js";
import { whyComic } from "../src/why-comic.js";

type Row = Record<string, unknown>;
type World = { entities: Row[]; elements: { things: Row } };
const item = (id: string, name = id) => ({ id, name, description: id });
const map = {
  entrySpaceId: "zone",
  spaces: [{ ...item("zone"), exits: [] }],
  entities: [item("cook", "Ann"), item("lamp"), item("box"), item("coin", "lamp")],
  amounts: { kinds: [{ kind: "oil", one: "measure", many: "measures", mass: 1 }] },
  fastenings: [{ id: "lid", kind: "latch", on: { entityId: "box" }, fastened: true }],
};
const oil = (quantity: number) => ({ kind: "oil", quantity });
const reader = { principalId: "p", worldMembershipId: "m", personaId: "eve" };

async function played() {
  const containment = { kind: "object", capacity: 4 };
  const { partition } = await spatialFixture([
    mover("cook", [0n, 0n], { conversationMode: "cognitive" }),
    mover("lamp", [0n, 0n], { containment, resource: oil(3), burning: true } as never),
    mover("box", [0n, 0n], { containment } as never),
    mover("coin", [0n, 0n], { containment: { ...containment, containerId: "box" } } as never),
  ]);
  const cold = { wetness: "dry", heat: "cold" };
  const steps: object[] = [];
  let state = {
    ...createWorldState(partition.state),
    visitors: [{ ...reader, spaceId: "zone", crossings: [], discoveries: [] }],
    elements: { fuels: [], things: { lamp: cold, box: cold } },
  } as unknown as World;
  function then(type: string, payload: object, next: Partial<World> | Row) {
    const kernel = !type.startsWith("visitor.");
    const attribution = { personaId: "zed" };
    const event = { type, payload, eventId: `e${steps.length}`, attribution };
    const before = state;
    state = { ...state, ...next };
    steps.push({ event, before, state, kernelEvent: kernel ? { type, payload } : undefined });
  }
  const lamp = (edit: (thing: Row) => Row) => ({
    entities: state.entities.map((t) => (t.objectId === "lamp" ? edit(t) : t)),
  });
  const reading = (id: string, now: Row) => ({
    elements: { ...state.elements, things: { ...state.elements.things, [id]: now } },
  });
  const fall = { objectId: "lamp", how: "fall", from: "whole", to: "cracked" };
  const dropped = { actorId: "cook", objectId: "lamp", damage: { changes: [fall] } };
  const step = { cause: "e0", step: "cracked" };
  const cracked = lamp((t) => ({ ...t, damage: step }));
  then("resident.dropped", dropped, cracked);
  const wet = { wetness: "soaked", heat: "warm", holds: "water", amount: 2 };
  then("elements.changed", { changes: [] }, reading("lamp", wet));
  const spent = lamp(({ burning: _, ...t }) => ({ ...t, resource: oil(0) }));
  then("amount.settled", { change: "use" }, spent);
  then("visitor.fastening", { outcome: "open" }, { fastenings: { latches: { lid: "open" } } });
  then("elements.changed", { changes: [] }, reading("box", { ...cold, heat: "burning" }));
  const burned = { kind: "burned", objectId: "box", setter: "persona:zed", ashGrams: 50 };
  const ash = reading("box", { ...cold, heat: "charred", ash: true });
  then("elements.changed", { changes: [burned] }, ash);
  const pieces = ["cup.piece-1"];
  const smash = { cause: "e6", objectId: "cups", how: "blow", from: "whole", to: "broken", pieces };
  const losses = [{ source: "cups", thing: { objectId: "cup" }, pieces }];
  then("visitor.use", { damage: encodeCanonicalNode({ changes: [smash], losses }) }, {});
  return (thing: string, starter: boolean, chosen?: string, firsthand = false) => {
    const [who, head] = [reader as never, state as never];
    const view = [true, undefined, firsthand, chosen] as const;
    const history = new DamageHistory(map as never, who, starter, head, ...view);
    for (const step of steps) history.visit(step as never, thing);
    return history.answer(thing);
  };
}

const kind = "change";
it("tells the starter all of it and a witness what they saw, in sentences", async () => {
  const ask = await played();
  const thing = "lamp";
  const drop = { kind, thing, how: "fall", from: "whole", to: "cracked", cause: "e0" };
  const by = { act: "drop", by: "cook", target: "lamp" };
  const wet = { kind, thing, cause: "e1", act: "exposure" };
  const all = ask("lamp", true);
  expect(all).toEqual({
    shows: "cracked",
    changes: [
      { ...drop, ...by },
      { ...wet, how: "wetness", from: "dry", to: "soaked" },
      { ...wet, how: "heat", from: "cold", to: "warm" },
      { ...wet, how: "contents", from: "none", to: "2 water" },
      { ...wet, how: "contents", cause: "e2", act: "use", from: "3 measures", to: "none" },
      { ...wet, how: "light", cause: "e2", act: "out of fuel", from: "lit", to: "out" },
    ],
  });
  // Warmth and a dry thing are felt, and nobody counts another's oil to the unit.
  expect(ask("lamp", false)).toEqual({
    shows: "cracked",
    changes: [
      { ...drop, ...by },
      { kind, thing, how: "wetness", to: "soaked" },
      { kind, thing, how: "contents", from: "none", to: "2 water" },
      { kind, thing, how: "contents", from: "a few measures", to: "none" },
      { kind, thing, how: "light", from: "lit", to: "out" },
    ],
  });
  expect(ask("box", true)).toMatchObject({
    shows: "ash",
    changes: [
      { how: "fastening", act: "unfasten", by: "zed", from: "fastened", to: "open" },
      { how: "caught", to: "burning" },
      { how: "burned", by: "zed", to: "ash", spilled: ["coin"], left: "50 g of ash" },
    ],
  });
  const page = { version: 1, entries: [], ...ask("lamp", false, undefined, true) } as const;
  const comic = await whyComic(page, true, undefined, {} as never);
  expect(comic).toHaveProperty("captions.1", "lamp was left soaked.");
  expect(comic).toHaveProperty("captions.4", "lamp went from lit to out.");
  // The coin is named "lamp", and the lamp's look handle is the issued one.
  expect(ask("visitor-object-1", true).changes).toEqual(all.changes);
  expect(ask("coin", true, "lamp").changes).toEqual(all.changes);
  expect(ask("visitor-object-3", true).changes).toEqual([]);
  // The unit that broke straight out of its group has that break in its own history.
  expect(ask("cup", true).changes).toMatchObject([{ thing: "cups", made: "cup", by: "zed" }]);
});
