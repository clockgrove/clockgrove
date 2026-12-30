// test-tier: 0
// test-seconds: 2
// test-claim: What a visitor breaks leaves only pieces of its weight, one of a group at a time, and
//   its stores. Mended together they are it again, a group weighs whole on what holds it, and
//   whoever chose or sheltered in a broken thing chooses again.

import {
  decodeOpaqueId,
  type EventId,
  type ObjectId,
  type SpaceId,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import {
  type AmountsPolicy,
  createWorldState,
  findEntity,
  tendedClaims,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import { withAmounts } from "../src/visitor/amounts.js";
import { type DamageAct, decideDamage, replayDamage } from "../src/visitor/damage.js";
import { decideVisitorAmount, mostVisitorAmount } from "../src/visitor/families/amounts.js";
import { emptyVisitorSenses } from "../src/visitor/knowledge.js";
import { thingMass } from "../src/visitor/loads.js";
import type { InstalledMap, MobilityState } from "../src/visitor/possessions.js";
import { restoreTargets } from "../src/visitor/restore.js";
import { MADE_AMOUNTS_MAX, makeAmount } from "../src/world/amount-rules.js";
import { floatingLevels } from "../src/world/waters.js";
import { food, needs, RAIN, shelter, utilityWorld, WITH } from "./decisions.scenario.js";
import { runChain } from "./environment.scenario.js";
import { mover, spatialFixture } from "./spatial.scenario.js";

const id = (value: string) => value as ObjectId;
const personaId = "ann" as WorldPersonaId;
const holder = { kind: "persona", personaId } as const;
const hammer = id("hammer");
const visitor = {
  personaId,
  spaceId: "zone" as SpaceId,
  roles: [],
  senses: emptyVisitorSenses,
  presentPersonas: [personaId],
};
const kind = (one: string, mass: number, material: string) => ({
  kind: one,
  one,
  many: `${one}s`,
  mass,
  splits: true,
  archetypeId: "fixture.object@1",
  physics: { material, shape: "box" as const, breakable: true },
});
const amounts: AmountsPolicy = {
  schemaVersion: 1,
  kinds: [
    kind("cup", 500, "clay"),
    kind("stone", 1000, "granite"),
    kind("tray", 900, "oak"),
    kind("bead", 2, "clay"),
    kind("coin", 5, "iron"),
    kind("hammer", 3000, "iron"),
    { ...kind("urn", 500, "clay"), archetypeId: "fixture.stockpile@1" },
  ],
  recipes: [
    {
      id: "tray",
      name: "A tray",
      uses: [{ kind: "cup", quantity: 1 }],
      makes: { kind: "tray", quantity: 1 },
    },
  ],
};
const map: InstalledMap = {
  entrySpaceId: "zone",
  spaces: [{ id: "zone", name: "zone", description: "zone", exits: [] }],
  spaceDefinitions: [{ id: "zone", version: 1, parent: null }],
  entities: [
    ...["hammer", "chest", "jar", "post", "den", "bin", "chair", "cups", "purse"].map((each) => ({
      id: each,
      name: each,
      description: each,
    })),
    ...["kept-1", "kept-2"].map((each) => ({
      id: each,
      name: each,
      description: each,
      protected: true,
    })),
  ],
  carrying: true,
  mobility: {
    bindings: [
      {
        scopeType: "world",
        scopeId: "world",
        policyId: "carry",
        policyVersion: "1",
        rules: {
          pickup: "allow",
          drop: "allow",
          moveWithinSpace: "allow",
          placeInContainer: "allow",
        },
      },
    ],
    archetypes: [
      { id: "fixture.object", mobility: "world" },
      { id: "fixture.stockpile", mobility: "anchored" },
      { id: "reference.bowl", mobility: "world", container: { open: true } },
    ],
    acceptsGifts: [],
  },
  facts: [
    { subject: "purse", fact: "mass", value: 500 },
    { subject: "visitor", fact: "mends", value: ["clay"] },
  ],
};
const physics = (mass: number, material: string) =>
  ({ mass, material, movable: true, breakable: true, shape: "box" }) as const;
const loose = { kind: "object", capacity: 200 } as const;
const thing = (key: string, mass: number, material: string, more: Partial<WorldEntity> = {}) =>
  mover(key, [0n, 0n], { containment: loose, physics: physics(mass, material), ...more });
const made = (key: string, of: string, quantity: number, more: Partial<WorldEntity> = {}) => {
  const { mass, physics: substance } = amounts.kinds.find((each) => each.kind === of)!;
  return thing(key, mass, substance!.material, {
    resource: { kind: of, quantity },
    made: true,
    ...more,
  });
};

async function yard(things: readonly WorldEntity[], more: Partial<WorldState> = {}) {
  const { partition } = await spatialFixture([thing("hammer", 3000, "iron"), ...things]);
  return playing({
    state: createWorldState({ ...partition.state, ...more }),
    possessions: [{ objectId: hammer, holder }],
  });
}
function playing(start: MobilityState) {
  let live = start;
  let acts = 0;
  const seen = () => withAmounts(map, amounts, live.state) as InstalledMap;
  const act = (action: DamageAct) => {
    acts += 1;
    const result = decideDamage(seen(), live, visitor, action, `act-${acts}` as EventId);
    if (!result.ok) throw new Error(result.reason);
    const state = createWorldState(result.state);
    // A move is journaled beside its damage; the damage alone replays a blow or a mend.
    if ("toolId" in action)
      expect(createWorldState(replayDamage(live.state, live.state, result.effects))).toEqual(state);
    live = { state, possessions: result.possessions };
    return result.changes;
  };
  return {
    act,
    hit: (key: string) => act({ kind: "hit", toolId: hammer, targetId: id(key) }),
    mend: (key: string, materialId: string) =>
      act({ kind: "mend", toolId: hammer, targetId: id(key), materialId: id(materialId) }),
    hold(...keys: string[]) {
      live = { ...live, possessions: [hammer, ...keys].map((k) => ({ objectId: id(k), holder })) };
    },
    make: (times = 1) =>
      decideVisitorAmount({ amounts } as never, seen(), live, visitor, {
        kind: "amount-make",
        recipeId: "tray",
        times,
      }),
    most: () =>
      mostVisitorAmount({ amounts } as never, seen(), live, visitor, {
        kind: "amount-make",
        recipeId: "tray",
      }),
    divide: (key: string) =>
      decideVisitorAmount({ amounts } as never, seen(), live, visitor, {
        kind: "amount-divide",
        objectId: key,
        quantity: 1,
      }),
    join: (key: string, withKey: string) =>
      decideVisitorAmount({ amounts } as never, seen(), live, visitor, {
        kind: "amount-join",
        objectId: id(key),
        withObjectId: id(withKey),
      }),
    targets: () =>
      restoreTargets(
        seen(),
        live,
        {
          personaId,
          principalId: decodeOpaqueId("ann", "PrincipalId"),
          worldMembershipId: decodeOpaqueId("member", "WorldMembershipId"),
          senses: emptyVisitorSenses,
        },
        visitor.spaceId,
      ),
    names: () => (seen().heaps ?? []).map(({ name }) => name).sort(),
    find: (key: string) => findEntity(live.state.entities, key),
    state: () => live.state,
    weight: (key: string) => thingMass(seen(), live.state, id(key)),
  };
}
const sherds = ["cup.piece-1", "cup.piece-2", "cup.piece-3", "cup.heap"];
const sum = (all: readonly number[]) => all.reduce((total, each) => total + each, 0);

it("leaves no cup where a made cup broke", async () => {
  const { find, hit, hold, make, names, targets } = await yard([made("cup", "cup", 1)]);
  hold("cup");
  expect(make()).toMatchObject({ ok: true });
  hold();
  expect(hit("cup")[0]?.pieces).toEqual(sherds);
  expect(find("cup")).toBeUndefined();
  expect(sherds.map((key) => find(key)?.resource)).toEqual(sherds.map(() => undefined));
  expect(names()).toEqual(["grit", "sherd", "sherd", "sherd"]);
  hold(...sherds);
  const choices = targets();
  expect(choices.get("cup")).toMatchObject({ id: "cup", name: "cup" });
  for (const key of sherds) expect(choices.get(key)).toBe(choices.get("cup"));
  expect(make()).toMatchObject({ ok: false, reason: "A tray takes 1 more cups." });
});

it("makes a thing of protected piles only while one of each stays", async () => {
  const pile = (key: string, quantity: number) =>
    thing(key, 500, "clay", { resource: { kind: "cup", quantity } });
  const { find, hold, make, most } = await yard([
    pile("kept-1", 2),
    pile("kept-2", 2),
    made("others", "cup", 1),
  ]);
  hold("kept-1", "kept-2");
  const two = make(2);
  if (!two.ok) throw new Error(two.reason);
  const left = ["kept-1", "kept-2"].map((key) => findEntity(two.state.entities, key)?.resource);
  expect(left).toEqual([
    { kind: "cup", quantity: 1 },
    { kind: "cup", quantity: 1 },
  ]);
  expect(most()).toBe(2);
  expect(make(3)).toMatchObject({ ok: false, code: "sealed" });
  expect(make(5)).toMatchObject({ ok: false, code: "not-possible" });
  // What is not protected goes whole.
  hold("kept-1", "kept-2", "others");
  expect(most()).toBe(3);
  expect(make(3)).toMatchObject({ ok: true });
  expect(find("others")?.resource).toEqual({ kind: "cup", quantity: 1 });
});

it("mends the pieces of a cup into one cup of its weight", async () => {
  const { find, hit, mend, names, state, weight } = await yard(
    [made("cup", "cup", 1), made("others", "cup", 2)],
    {
      claims: tendedClaims(
        undefined,
        { place: "thing", id: "cup", tendedBy: personaId, tendedAt: 0n, act: "claim" } as never,
        { afterMs: 1000, warnMs: 100, standing: "stays" },
      ),
    },
  );
  expect(weight("cup")).toBe(500);
  hit("cup");
  expect(sherds.map(weight)).toEqual([150, 150, 150, 50]);
  mend("cup.piece-2", "cup.piece-1");
  mend("cup.piece-2", "cup.heap");
  expect([weight("cup.piece-2"), find("cup.piece-2")?.resource]).toEqual([350, undefined]);
  expect(mend("cup.piece-2", "cup.piece-3")).toMatchObject([{ how: "mend", made: "cup" }]);
  expect(find("cup")).toMatchObject({ made: true, resource: { kind: "cup", quantity: 1 } });
  expect([weight("cup"), names()]).toEqual([500, ["cup", "cups"]]);
  expect(state().claims?.map((claim) => claim.id)).toEqual(["cup"]);
  hit("cup");
  expect(sum(sherds.map(weight))).toBe(500);

  // A cracked cup put in with whole ones would be mended for nothing.
  const { act, join } = await yard([made("cup", "cup", 1), made("others", "cup", 2)]);
  act({ kind: "pickup", objectId: id("cup") });
  expect(act({ kind: "drop", objectId: id("cup") })).toMatchObject([{ to: "cracked" }]);
  expect(join("cup", "others")).toMatchObject({
    reason: "It is not whole enough to go with the others.",
  });
});

it("mends a bead too light to part from its one sherd, but no sherd that is only a part", async () => {
  const { find, hit, mend, weight } = await yard([made("bead", "bead", 1), made("cup", "cup", 1)]);
  expect(hit("bead")[0]?.pieces).toEqual(["bead.piece-1"]);
  expect(weight("bead.piece-1")).toBe(2);
  expect(mend("bead.piece-1", "bead.piece-1")).toMatchObject([{ how: "mend", made: "bead" }]);
  expect([find("bead.piece-1"), find("bead")?.resource]).toEqual([
    undefined,
    { kind: "bead", quantity: 1 },
  ]);
  expect(weight("bead")).toBe(2);
  hit("cup");
  expect(() => mend("cup.piece-1", "cup.piece-1")).toThrow("another piece");
});

it("puts what is fixed in place together on the ground, never in the hand", async () => {
  const urn = made("urn", "urn", 1, { archetypeId: "fixture.stockpile@1" });
  const { act, find, hit, mend } = await yard([urn]);
  expect(() => act({ kind: "pickup", objectId: id("urn") })).toThrow("fixed in place");
  const [first, ...rest] = hit("urn")[0]!.pieces!;
  act({ kind: "pickup", objectId: first! });
  const last = rest.pop()!;
  for (const piece of rest) mend(first!, piece);
  expect(() => mend(first!, last)).toThrow("put the pieces down first");
  // Clay cracks when it is dropped, and is mended all the same.
  act({ kind: "drop", objectId: first! });
  mend(first!, last);
  expect(find("urn")).toMatchObject({ resource: { kind: "urn", quantity: 1 } });
});

it("makes nothing more in a cup mended heavier, whose weight is of one", async () => {
  const heavy = { damage: { cause: "before", step: "whole", mended: true, mass: 650 } } as const;
  const { state } = await yard([
    made("cup", "cup", 1, heavy),
    made("sound", "cup", 1),
    made("clay", "stone", 1),
    thing("pot", 800, "clay", { resource: { kind: "food", quantity: 1 }, ...heavy }),
  ]);
  const uses = [{ kind: "stone", quantity: 1 }];
  const recipes = ["cup", "food"].map((makes) => ({
    id: makes,
    name: makes,
    uses,
    makes: { kind: makes, quantity: 1 },
  }));
  const at = (key: string) => findEntity(state().entities, key)!;
  const making = (recipeId: string, into: string) =>
    makeAmount({ amounts: { ...amounts, recipes } } as never, state(), {
      actorId: personaId,
      recipeId,
      times: 1,
      sources: [at("clay")],
      into: at(into),
    });
  expect(making("cup", "cup")).toMatchObject({ ok: false, path: "payload.intoObjectId" });
  expect(making("cup", "sound")).toMatchObject({ ok: true });
  // A mended pot only holds the food.
  expect(making("food", "pot")).toMatchObject({ ok: true });
});

it("counts what one act has set apart against the most made things a world holds", async () => {
  const strike = async (others: number) => {
    const { act, hold, state } = await yard([
      made("hammers", "hammer", 2, { damage: { cause: "before", uses: 19 } }),
      made("trays", "tray", 2),
      ...Array.from({ length: others }, (_, at) => made(`stone-${at}`, "stone", 1)),
    ]);
    hold("hammers");
    // The blow sets a cracked tray apart, and the twentieth use a marked hammer.
    act({ kind: "hit", toolId: id("hammers"), targetId: id("trays") });
    return state().entities.filter((each) => each.made).length;
  };
  expect(await strike(MADE_AMOUNTS_MAX - 4)).toBe(MADE_AMOUNTS_MAX);
  await expect(strike(MADE_AMOUNTS_MAX - 3)).rejects.toThrow("no room to set one apart");
});

it("breaks one cup of ten at a blow and cracks one at a lighter one", async () => {
  const { find, hit, names, state, weight } = await yard([made("cups", "cup", 10)]);
  expect(weight("cups")).toBe(5000);
  const [{ pieces } = {}] = hit("cups");
  expect(find("cups")?.resource).toEqual({ kind: "cup", quantity: 9 });
  expect([weight("cups"), pieces?.map(weight)]).toEqual([4500, [150, 150, 150, 50]]);
  expect(names()).toEqual(["cups", "grit", "sherd", "sherd", "sherd"]);
  expect(state().entities).toHaveLength(6);

  // An oak tray only marks at an iron hammer's blow: that one lies apart from the rest.
  const trays = await yard([made("trays", "tray", 3)]);
  const [{ made: apart } = {}] = trays.hit("trays");
  expect(trays.find("trays")).toMatchObject({ resource: { quantity: 2 } });
  expect(trays.find("trays")?.damage).toBeUndefined();
  expect(trays.find(apart!)).toMatchObject({
    resource: { kind: "tray", quantity: 1 },
    partOf: "trays",
    damage: { step: "cracked" },
  });
  expect(trays.join(apart!, "trays")).toMatchObject({ ok: false });
  const [broken] = trays.hit(apart!);
  const choices = trays.targets();
  expect(choices.get(apart!)).toMatchObject({ id: apart, name: "tray" });
  expect(choices.get(broken!.pieces![0]!)).toBe(choices.get(apart!));
  // A fall meets all of them, and the pieces weigh what all of them did.
  const dropped = await yard([
    made("cups", "cup", 10, { damage: { cause: "before", step: "cracked" } }),
  ]);
  dropped.act({ kind: "pickup", objectId: id("cups") });
  const [fell] = dropped.act({ kind: "drop", objectId: id("cups") });
  expect(sum(fell!.pieces!.map(dropped.weight))).toBe(5000);
});

it("keeps each part of a soaked pile wet and of a burned pile ash when divided and used for a recipe", async () => {
  const ash = { wetness: "dry", heat: "charred", ash: true } as const;
  const wet = { wetness: "soaked", heat: "cold" } as const;
  const pile = (cups: typeof ash | typeof wet) =>
    yard(
      [
        thing("cups", 500, "wood", { resource: { kind: "cup", quantity: 2 } }),
        made("whole", "cup", 1),
      ],
      {
        elements: {
          fire: true,
          intervalMs: 1000n,
          integratedAt: 0n,
          covered: [],
          water: [],
          spilled: [],
          fuels: [{ id: "cups", material: "wood", sealed: [], declared: true, unburnable: false }],
          things: { cups },
        },
      },
    );
  const parted = (await pile(wet)).divide("cups");
  if (!parted.ok) throw new Error(parted.reason);
  const { fuels, things } = parted.state.elements!;
  expect(fuels.map((fuel) => fuel.material)).toEqual(["wood", "wood"]);
  expect(Object.values(things)).toEqual([wet, wet]);
  const world = await pile(ash);
  const split = world.divide("cups");
  if (!split.ok) throw new Error(split.reason);
  const part = split.state.entities.find((t) => t.partOf === "cups")!;
  expect(part.resource?.quantity).toBe(1);
  expect(split.state.elements?.things).toEqual({ cups: ash, [part.objectId]: ash });
  const after = playing({ state: split.state, possessions: [] });
  after.hold(part.objectId);
  expect(after.make()).toMatchObject({ ok: false });
  expect(after.join(part.objectId, "whole")).toMatchObject({
    ok: false,
    reason: "It has burned to ash.",
  });
});

it("divides a cracked pack pile into cracked units after a fall", async () => {
  const world = await yard([
    thing("cups", 500, "clay", { resource: { kind: "cup", quantity: 2 } }),
  ]);
  world.act({ kind: "pickup", objectId: id("cups") });
  expect(world.act({ kind: "drop", objectId: id("cups") })).toMatchObject([{ to: "cracked" }]);
  const split = world.divide("cups");
  if (!split.ok) throw new Error(split.reason);
  const cups = split.state.entities.filter((t) => t.resource?.kind === "cup");
  expect(cups.map((t) => [t.resource?.quantity, t.damage?.step])).toEqual([
    [1, "cracked"],
    [1, "cracked"],
  ]);
});

it("fills a cracked purse like a whole one without fire or water", async () => {
  const world = await yard([
    thing("purse", 500, "clay", { resource: { kind: "coin", quantity: 2, capacity: 3 } }),
    made("coins", "coin", 2),
  ]);
  expect(world.state().elements).toBeUndefined();
  const fill = () => {
    const joined = world.join("coins", "purse");
    if (!joined.ok) throw new Error(joined.reason);
    expect(findEntity(joined.state.entities, "coins")?.resource?.quantity).toBe(1);
    const purse = findEntity(joined.state.entities, "purse");
    expect(purse?.resource).toEqual({ kind: "coin", quantity: 3, capacity: 3 });
    return purse;
  };
  expect(fill()?.damage).toBeUndefined();
  world.act({ kind: "pickup", objectId: id("purse") });
  expect(world.act({ kind: "drop", objectId: id("purse") })).toMatchObject([{ to: "cracked" }]);
  expect(fill()?.damage?.step).toBe("cracked");
  const split = world.divide("purse");
  if (!split.ok) throw new Error(split.reason);
  const coin = split.state.entities.find((t) => t.partOf === "purse");
  expect(coin?.resource).toEqual({ kind: "coin", quantity: 1 });
  expect(coin?.damage).toBeUndefined();
});

it("weighs a hundred stones the same in a group as apart", async () => {
  const chest = thing("chest", 6000, "oak", { archetypeId: "reference.bowl@1" });
  const inside = { containment: { ...loose, containerId: id("chest") } };
  const strain = async (things: readonly WorldEntity[], last: string) => {
    const world = await yard([chest, ...things]);
    world.hold(last);
    return world.act({ kind: "placeInContainer", objectId: id(last), containerId: id("chest") });
  };
  // Six kilos of oak bear sixty; a hundred of stone move them one step.
  const apart = Array.from({ length: 99 }, (_, at) => made(`stone-${at}`, "stone", 1, inside));
  const separate = await strain([...apart, made("last", "stone", 1)], "last");
  expect(separate).toMatchObject([{ how: "load", from: "whole", to: "marked" }]);
  expect(await strain([made("last", "stone", 100)], "last")).toEqual(separate);

  const post = { id: id("post"), part: "post", restsOn: [], joinedTo: [], bears: 40_000 } as const;
  const resting = (key: string) =>
    ({ id: id(key), part: "panel", restsOn: [post.id], joinedTo: [], bears: 0 }) as const;
  const settle = async (stones: readonly WorldEntity[]) => {
    const parts = stones.map(({ objectId }) => resting(objectId));
    const world = await yard([thing("post", 5000, "oak"), thing("chair", 5000, "oak"), ...stones], {
      structure: [post, ...parts],
    });
    return world.hit("chair").filter((change) => change.objectId === "post");
  };
  const fallen = [{ how: "collapse", to: "fallen" }];
  const fifty = Array.from({ length: 50 }, (_, at) => made(`stone-${at}`, "stone", 1));
  expect((await settle(fifty)).slice(0, 1)).toMatchObject(fallen);
  expect((await settle([made("stones", "stone", 50)])).slice(0, 1)).toMatchObject(fallen);
  expect(await settle([made("stones", "stone", 40)])).toEqual([]);

  // A five-kilo raft floats under five of stone, and under no more.
  const afloat = (count: number) => {
    const aboard = { containment: { ...loose, containerId: id("raft") } };
    const entities = [thing("raft", 5000, "wood"), made("stones", "stone", count, aboard)];
    const elements = {
      waters: [{ spaceId: "zone", level: 2 }],
      masses: [],
      fuels: [{ id: "raft", material: "wood" }],
      things: {},
    };
    return floatingLevels({ entities, elements } as never, { amounts } as never)?.get("raft");
  };
  expect([afloat(5), afloat(6)]).toEqual([2, undefined]);
});

it.each(["food", "water"])("keeps the food and water in a broken jar: %s", async (stored) => {
  const { find, hit, state } = await yard([
    thing("jar", 800, "clay", { resource: { kind: stored, quantity: 7 } }),
  ]);
  hit("jar");
  expect(find("jar")).toBeUndefined();
  expect(state().entities.flatMap(({ resource }) => resource ?? [])).toEqual([
    { kind: stored, quantity: 7 },
  ]);
});

it.each([
  ["a shelter it walks to", "den", false, "den-2"],
  // What the bin held lies among its pieces, nearer than the other.
  ["food it walks to", "bin", false, "bin.piece-1"],
  ["the shelter it is in", "den", true, "den-2"],
] as const)("chooses again when %s breaks", async (_, target, inside, next) => {
  const spare = target === "den" ? shelter("den-2", [3000, 0]) : food("bin-2", [3000, 0]);
  const near = target === "den" ? shelter("den", [2000, 0]) : food("bin", [2000, 0]);
  const base = await utilityWorld(
    WITH({
      ...(target === "den" ? RAIN : {}),
      hunger: 0,
      initial: [target === "den" ? needs(0, 9000, 0) : needs(9000, 0, 0)],
      starts: [[inside ? 2000 : 0, 0]],
      items: [near, spare],
      located: [inside ? "den" : null],
      scripted: [target, spare.id].map((targetObjectId) => ({
        ref: `scripted:belief:${targetObjectId}`,
        kind: "belief",
        actorId: "t-weather",
        targetObjectId,
        value: 5000,
        // Later than the test runs, so it weighs in no choice here.
        effectiveAt: 9_000_000,
      })),
      utility: { ...WITH({}).utility, unitsPerSecond: 500n, perceptionRange: 9000n },
    } as never),
  );
  const chosen = runChain(base, "choose", 1500n).world;
  const actor = (state: WorldState) => findEntity(state.entities, "t-weather")!;
  expect(actor(chosen.state).selectedAction?.targetObjectId).toBe(target);
  expect(actor(chosen.state).locationId).toBe(inside ? "den" : undefined);
  const { pose, spaceId } = actor(chosen.state);
  const brittle = { containment: loose, physics: physics(400, "glass") };
  const state = createWorldState({
    ...chosen.state,
    entities: [
      ...chosen.state.entities.map((t) => (t.objectId === target ? { ...t, ...brittle } : t)),
      { ...thing("hammer", 3000, "iron"), pose, spaceId, archetypeId: "reference.bowl@1" },
    ],
  });
  const world = playing({ state, possessions: [{ objectId: hammer, holder }] });
  expect(world.hit(target)).toMatchObject([{ objectId: target, to: "broken" }]);
  expect(actor(world.state()).selectedAction).toBeUndefined();
  expect(actor(world.state()).locationId).toBeUndefined();
  // Nor does anything it was born believing name what has gone.
  expect(world.state().scriptedCognition?.entries).toMatchObject([{ targetObjectId: spare.id }]);
  const after = runChain({ ...chosen, state: world.state() }, "again", 3500n);
  const again = after.events.find((event) => event.type === "routine.selected");
  expect(again?.payload).toMatchObject({ action: { targetObjectId: next } });
});
