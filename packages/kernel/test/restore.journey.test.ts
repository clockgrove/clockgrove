// test-tier: 0
// test-seconds: 2
// test-claim: A restore reverses just one loss, respects later mends, placement and bearing loads, gives back the condition before a fire or a bare prop's break, and replays without the pack.

import {
  decodeCanonicalNode,
  type EventId,
  encodeCanonicalNode,
  type ObjectId,
  type SpaceId,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import { createWorldState, findEntity, withEntities, withoutThing } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { type DamageAct, decideDamage } from "../src/visitor/damage.js";
import { withDamage } from "../src/visitor/damage-matter.js";
import { decideVisitorUse } from "../src/visitor/families/using.js";
import { emptyVisitorSenses } from "../src/visitor/knowledge.js";
import type { InstalledMap, MobilityState } from "../src/visitor/possessions.js";
import {
  type BreakLoss,
  decideRestore,
  type RestoreEffect,
  replayRestore,
  restoreTargets,
} from "../src/visitor/restore.js";
import { initialWorldElements } from "../src/world/elements.js";
import { environmentWorld, GOLDEN_SPEC, runChain } from "./environment.scenario.js";
import { mover, spatialFixture } from "./spatial.scenario.js";

const id = (key: string) => key as ObjectId;
const hammer = id("hammer"),
  chair = id("chair"),
  post = id("post"),
  floor = id("floor"),
  box = id("box");
const personaId = "ann" as WorldPersonaId;
const visitor = { personaId, spaceId: "zone" as SpaceId, roles: [], presentPersonas: [personaId] };
const description = (id: string) => ({ id, name: id, description: id });
const policy: InstalledMap = {
  entrySpaceId: "zone",
  spaces: [{ ...description("zone"), exits: [] }],
  spaceDefinitions: [{ id: "zone", version: 1, parent: null }],
  entities: [hammer, chair, post, floor, box].map(description),
  mobility: {
    bindings: [
      {
        scopeType: "world",
        scopeId: "world",
        policyId: "carry",
        policyVersion: "1",
        rules: { pickup: "allow", drop: "allow", moveWithinSpace: "allow" },
      },
    ],
    archetypes: [{ id: "fixture.object", mobility: "world", container: { open: true } }],
    acceptsGifts: [],
  },
  facts: [
    ...[hammer, chair, post, floor].flatMap((subject) => [
      { subject, fact: "mass", value: subject === hammer ? 3000 : 5000 },
      { subject, fact: "material", value: subject === hammer ? "iron" : "wood" },
    ]),
    { subject: "visitor", fact: "mends", value: ["wood"] },
  ],
};
const loose = { containment: { kind: "object", capacity: 1 } } as const;
async function start(): Promise<MobilityState> {
  const { partition } = await spatialFixture([
    mover(hammer, [0n, 0n], loose),
    mover(box, [2n, 0n], loose),
    mover(chair, [2n, 0n], { containment: { ...loose.containment, containerId: box } }),
    mover(post, [3n, 0n], loose),
    mover(floor, [8n, 0n], loose),
  ]);
  return {
    state: createWorldState({
      ...partition.state,
      assetBindings: [{ bindingId: "seat", subjectId: chair, assetId: "oak" }],
      structuralRelationships: [{ id: "pair", kind: "beside", fromId: chair, toId: box }],
      structure: [
        { id: post, part: "post", restsOn: [], joinedTo: [], bears: 5000 },
        { id: floor, part: "floor", restsOn: [post], joinedTo: [], bears: 0 },
      ],
    }),
    possessions: [{ objectId: hammer, holder: { kind: "persona", personaId } }],
  };
}
function act(before: MobilityState, targetId: ObjectId, event: string, materialId?: ObjectId) {
  const action: DamageAct = materialId
    ? { kind: "mend", toolId: hammer, targetId, materialId }
    : { kind: "hit", toolId: hammer, targetId };
  return damage(before, action, event);
}
function damage(before: MobilityState, action: DamageAct, event: string) {
  const result = decideDamage(
    withDamage(policy, before.state),
    before,
    visitor,
    action,
    event as EventId,
  );
  if (!result.ok) throw new Error(result.reason);
  return { ...result, state: createWorldState(result.state) };
}
function restore(before: MobilityState, target: ObjectId, loss?: BreakLoss) {
  const result = decideRestore(policy, before, personaId, target, "return" as EventId, loss);
  if (!result.ok) throw new Error(result.reason);
  const recorded = decodeCanonicalNode(encodeCanonicalNode(result.effect)) as RestoreEffect;
  expect(createWorldState(replayRestore(before.state, recorded))).toEqual(
    createWorldState(result.state),
  );
  expect(result.effect).toMatchObject({ personaId, cause: "return" });
  return result;
}

it("returns the cracked chair to its box without undoing a mend, or sets it down if the box is gone or full", async () => {
  const cracked = act(await start(), chair, "first");
  const broken = act(cracked, chair, "second");
  const loss = decodeCanonicalNode(encodeCanonicalNode(broken.effects.losses![0]!)) as BreakLoss;
  const mended = act(act(broken, post, "mark"), post, "mend", id("chair.piece-1"));
  const carried = damage(mended, { kind: "pickup", objectId: id("chair.piece-2") }, "carry");
  const restored = restore(carried, chair, loss);
  expect(restored.possessions.map((p) => p.objectId)).toEqual([hammer]);
  expect(restored.state.entities.map((t) => t.objectId)).toEqual([box, chair, floor, hammer, post]);
  expect(restored.state.assetBindings).toEqual([
    { bindingId: "seat", subjectId: chair, assetId: "oak" },
  ]);
  expect(restored.state.structuralRelationships).toEqual([
    { id: "pair", kind: "beside", fromId: chair, toId: box },
  ]);
  expect(restored.effect.removed).toEqual(["chair.heap", "chair.piece-2"]);
  expect(findEntity(restored.state.entities, chair)).toEqual(
    findEntity(cracked.state.entities, chair),
  );
  expect(findEntity(restored.state.entities, chair)?.damage).toEqual({
    cause: "first",
    step: "cracked",
  });
  expect(findEntity(restored.state.entities, post)?.damage).toMatchObject({
    mass: 7000,
    mended: true,
  });
  const other = mover("other", [2n, 0n], {
    containment: { ...loose.containment, containerId: box },
  });
  for (const state of [
    withoutThing(mended.state, box),
    { ...mended.state, entities: withEntities(mended.state.entities, [["other", other]]) },
  ]) {
    const back = restore({ ...mended, state: createWorldState(state) }, chair, loss);
    expect(back.effect.thing.containment).toEqual(loose.containment);
    expect(back.effect.thing.pose).toEqual(mover(chair, [2n, 0n]).pose);
  }
});

it("stands the fallen floor at its old site only on a present post with enough capacity", async () => {
  const broken = act(act(await start(), post, "first"), post, "second");
  const stand = (current: MobilityState) =>
    decideRestore(policy, current, personaId, floor, "stand" as EventId);
  expect(stand(broken)).toMatchObject({
    ok: false,
    code: "missing-support",
    supports: [post],
    reason: "A standing support is missing. Put it back first.",
  });
  const supported = restore(broken, post, broken.effects.losses![0]!);
  const weaker = createWorldState({
    ...supported.state,
    structure: supported.state.structure!.map((p) => (p.id === post ? { ...p, bears: 4999 } : p)),
  });
  expect(stand({ ...supported, state: weaker })).toMatchObject({
    ok: false,
    code: "overloaded",
    supports: [post],
  });
  const taken = damage(supported, { kind: "pickup", objectId: floor }, "take");
  const back = restore(taken, floor);
  expect(back.possessions.map((p) => p.objectId)).toEqual([hammer]);
  expect(back.effect.thing.pose).toEqual(mover(floor, [8n, 0n]).pose);
  expect(back.effect.thing.damage).toEqual({ cause: "return" });
  expect(stand(back)).toMatchObject({ ok: false, code: "not-lost" });
});

it("puts a bare prop back as it was before a use broke it", async () => {
  const uses = { toolUses: ["strike"], targetUses: ["strike"], visitorUses: ["strike"] } as const;
  const map = {
    ...policy,
    entities: policy.entities.map((e) => ({ ...e, ...uses })),
    facts: [],
  };
  const world = await start();
  const physics = { shape: "box", movable: true, breakable: true, mass: 3000, material: "steel" };
  const entities = world.state.entities.map((t) => ({
    ...t,
    physics,
    ...(t.objectId === post && { useCondition: { opened: true } }),
  }));
  const before = { ...world, state: createWorldState({ ...world.state, entities } as never) };
  const strike = { toolId: hammer, targetId: post, use: "strike" } as const;
  const broke = decideVisitorUse(map, before, visitor, strike, "smash" as EventId);
  if (!broke.ok) throw new Error(broke.reason);
  const current = { ...before, state: createWorldState(broke.state) };
  expect(findEntity(current.state.entities, post)?.useCondition?.broken).toBe(true);
  const who = { ...visitor, principalId: "ann", worldMembershipId: "ann" };
  const senses = emptyVisitorSenses;
  expect([...restoreTargets(map, current, { ...who, senses } as never, "zone").values()]).toEqual([
    { id: post, name: "post" },
  ]);
  const back = restore(current, post);
  expect(back.effect).toMatchObject({ from: "broken", lostAt: "smash", removed: [] });
  expect(findEntity(back.state.entities, post)).toEqual(findEntity(before.state.entities, post));
});

const worn = { mark: 2, damageEventId: "first" } as const;
it.each([
  [undefined, { step: "whole" }],
  [
    { cause: "first", step: "cracked", mended: true, mass: 700 },
    { step: "cracked", mended: true, mass: 700 },
  ],
] as const)(
  "restores a burned vessel dry, empty and in its last condition",
  async (damage, kept) => {
    const base = await environmentWorld({
      ...GOLDEN_SPEC,
      actors: [["jug", null]],
      segments: [[24000, 0, "mild"]],
    });
    const { needs: _, ...jug } = base.state.entities[0]!;
    const elements = initialWorldElements(
      {
        entities: [{ id: "jug" }],
        game: { fire: true },
        elementClasses: [{ material: "linen", class: "cloth" }],
        facts: Object.entries({
          material: "linen",
          heat: "burning",
          capacity: 3,
          holds: "oil",
          amount: 2,
        }).map(([fact, value]) => ({ subject: "jug", fact, value, status: "confirmed" })),
      },
      0n,
      base.template.pack.pack.policy.decisionIntervalMs,
    )!;
    const state = createWorldState({
      ...base.state,
      entities: [{ ...jug, ...(damage && { damage, useCondition: worn }) }],
      elements,
    });
    expect(elements.things.jug?.amount).toBe(2);
    const burned = runChain({ ...base, state, schedules: [] }, "burn", 3000n).world.state;
    expect(burned.elements?.things.jug?.ash).toBe(true);
    const back = restore({ state: burned, possessions: [] }, id("jug"));
    expect(back.state.elements?.things.jug).toEqual({ wetness: "dry", heat: "cold" });
    expect(back.effect.thing.damage).toEqual({ ...kept, cause: "return" });
    expect(back.effect.thing.useCondition).toEqual(damage && worn);
    expect(back.state.elements?.spilled).toEqual(burned.elements?.spilled);
  },
);

async function stockedChair(made: boolean) {
  const before = await start();
  const thing = findEntity(before.state.entities, chair)!;
  const stocked = {
    ...thing,
    ...(made && { made }),
    resource: { kind: made ? "seat" : "food", quantity: 3, ...(!made && { capacity: 4 }) },
  };
  return {
    ...before,
    state: createWorldState({
      ...before.state,
      entities: withEntities(before.state.entities, [[chair, stocked]]),
    }),
  };
}

function breakWood(before: MobilityState, target: ObjectId) {
  return act(act(before, target, `crack-${target}`), target, `break-${target}`);
}

it("removes the third-generation heap of one broken unit without taking the group", async () => {
  const apart = act(await stockedChair(true), chair, "split");
  const unit = apart.changes[0]!.made!;
  const broken = act(apart, unit, "break");
  const first = breakWood(broken, id(`${unit}.piece-1`));
  const last = breakWood(first, id(`${unit}.piece-1.piece-1`));
  const heap = id(`${unit}.piece-1.piece-1.heap`);
  expect(findEntity(last.state.entities, heap)?.damage?.piece?.heap).toBe(true);
  const loss = broken.effects.losses![0]!;
  const remote = findEntity(last.state.entities, heap)!;
  const local = { ...last, state: withoutThing(last.state, heap) };
  expect(
    decideRestore(policy, local, personaId, unit, "return" as EventId, loss, [remote]),
  ).toEqual({ ok: false, code: "not-lost", reason: "The pieces cannot all be gathered here." });
  const back = restore(last, unit, loss);
  expect(back.effect.removed).toContain(heap);
  expect(back.state.entities.filter((t) => t.damage?.piece)).toEqual([]);
  expect(findEntity(back.state.entities, chair)?.resource?.quantity).toBe(2);
  expect(back.effect.thing.resource).toEqual({ kind: "seat", quantity: 1 });
});

it("recovers only the stores left on a descendant of the first fragment", async () => {
  const broken = breakWood(await stockedChair(false), chair);
  const first = id("chair.piece-1");
  const piece = findEntity(broken.state.entities, first)!;
  const remaining = { ...piece, resource: { kind: "food", quantity: 2 } };
  const state = createWorldState({
    ...broken.state,
    entities: withEntities(broken.state.entities, [[first, remaining]]),
  });
  const again = breakWood({ ...broken, state }, first);
  const back = restore(again, chair, broken.effects.losses![0]!);
  expect(back.effect.thing.resource).toEqual({ kind: "food", quantity: 2, capacity: 4 });
  expect(back.state.entities.filter((t) => t.damage?.piece)).toEqual([]);
});
