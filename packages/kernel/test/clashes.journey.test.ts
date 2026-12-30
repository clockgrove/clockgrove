// test-tier: 0
// test-seconds: 1
// test-claim: Live encounters bind local groups and orders, spend condition and enforce pack outcomes.

import type { SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import {
  type Clash,
  changeAmounts,
  goneTo,
  parseVisitorAmountFact,
  validateAmounts,
  type WorldBehaviorPolicy,
  type WorldState,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import { emptyVisitorSenses } from "../src/index.js";
import { applyVisitorAmountFact, withAmounts } from "../src/visitor/amounts.js";
import { clashChoices, prepareClash } from "../src/visitor/clash.js";
import type { VisitorMap } from "../src/visitor/map.js";
import { divideAmount } from "../src/world/amount-rules.js";
import { mover, spatialFixture } from "./spatial.scenario.js";

const stand = {
  id: "hold",
  force: 0,
  protection: 1,
  ground: 0,
  cover: 0,
  tiredness: 0,
  supplies: 0,
};
const push = {
  id: "advance",
  force: 5,
  protection: 0,
  ground: 1,
  cover: -1,
  tiredness: 2,
  supplies: -2,
};
const visitor = {
  senses: emptyVisitorSenses,
  spaceId: "zone" as SpaceId,
  personaId: "observer" as WorldPersonaId,
};
async function encounter(rule: Clash, groups: [string, string, number][]) {
  const { pack, partition } = await spatialFixture(
    groups.map(([id, kind, quantity]) =>
      mover(id, [0n, 0n], {
        containment: { kind: "object", capacity: 1 },
        resource: { kind, quantity, battle: { supplies: 2, tiredness: 1 } },
      }),
    ),
  );
  const world: WorldBehaviorPolicy = {
    ...pack.pack.policy,
    amounts: {
      schemaVersion: 1,
      kinds: [...new Set(groups.map((g) => g[1]))].map((kind) => ({
        kind,
        one: kind,
        many: kind + "s",
        mass: 1,
        splits: true,
        archetypeId: "fixture.object@1",
        uses: ["strike"],
        physics: { material: "wood", shape: "box", breakable: true },
      })),
      clashes: [rule],
    },
  };
  validateAmounts(world, pack.pack.archetypes);
  const map: VisitorMap = {
    handles: new Map([["blue", "public-riders"]]),
    entrySpaceId: "zone",
    spaces: [{ id: "zone", name: "here", description: "here", exits: [] }],
    entities: groups.map(([id]) => ({
      id,
      name: id,
      description: id,
      targetUses: ["strike"],
      visitorUses: ["strike"],
    })),
  };
  function here(state: WorldState, spaceId = visitor.spaceId) {
    const observer = { ...visitor, spaceId };
    const policy = withAmounts(map, world.amounts, state);
    const current = { state, possessions: [] };
    const choices = [...clashChoices(world, policy, current, observer)];
    const prepare = (id: string) => prepareClash(world, policy, current, observer, id);
    return {
      choices,
      prepare,
      commit(id = choices[0]!.id) {
        const fight = prepare(id);
        if (!fight.ok) throw new Error(fight.reason);
        const result = fight.commit("");
        const recorded = parseVisitorAmountFact(result.fact)!;
        expect(applyVisitorAmountFact(state, recorded)).toEqual(result.state);
        return { state: result.state, ...recorded.clash! };
      },
    };
  }
  return { world, here, state: partition.state };
}

it("offers a newly divided tactical unit both orders and recalculates pressure on changed ground", async () => {
  const { state, world, here } = await encounter(
    {
      id: "field",
      terrain: [{ spaceId: "zone", ground: 2, cover: 1 }],
      left: { kind: "guard", orders: [stand, push] },
      right: { kind: "rider", orders: [stand] },
    },
    [
      ["red", "guard", 25],
      ["blue", "rider", 22],
      ["grey", "rider", 15],
    ],
  );
  const split = divideAmount(world, state, { objectId: "red", quantity: 12 });
  if (!split.ok) throw new Error("division refused");
  const divided = changeAmounts(state, split.change);
  const id = split.change.payload.objectId;
  const scene = here(divided);
  expect(scene.choices).toHaveLength(8);
  const pair = scene.choices.filter((c) => c.left === id && c.right === "blue");
  expect(pair).toHaveLength(2);
  expect(scene.commit(pair[0]!.id).right.quantity).toBe(2);
  const selected = pair[1]!.id;
  expect(JSON.parse(selected)).toEqual(["field", id, "public-riders", "advance", "hold"]);
  expect(scene.prepare(selected.replace("advance", "unknown")).ok).toBe(false);
  const first = scene.commit(selected);
  expect(first.left).toMatchObject({
    quantity: 5,
    pressure: 6,
    protection: 1,
    after: { supplies: 0, tiredness: 3, position: { ground: 3, cover: 0 } },
  });
  expect(first.right.quantity).toBe(3);
  const second = here(first.state).commit(selected);
  expect(second.left).toMatchObject({ quantity: 5, pressure: 5, protection: 0 });
  expect(second.right).toMatchObject({ pressure: 3, quantity: 1 });
  const destination = "away" as SpaceId;
  const away = {
    ...first.state,
    entities: first.state.entities.map((e) =>
      e.objectId === id ? goneTo(e, destination, e.pose) : e,
    ),
  };
  expect(here(away).prepare(selected).ok).toBe(false);
  expect(here(away).choices).toHaveLength(4);
  const met = {
    ...away,
    entities: away.entities.map((e) =>
      e.objectId === "blue" ? goneTo(e, destination, e.pose) : e,
    ),
  };
  const next = here(met, destination).commit(selected);
  expect(next.left).toMatchObject({
    protection: 0,
    pressure: 5,
    after: { position: { spaceId: "away", ground: 1, cover: 0 } },
  });
  expect(next.right.pressure).toBe(2);
});

it("wipes out a ship's crew and credits the other crew only the declared benefit", async () => {
  const { state, here } = await encounter(
    {
      id: "boarding",
      left: { kind: "crew", orders: [{ ...stand, id: "board" }], wipeout: { opponentSupplies: 3 } },
      right: { kind: "crew", orders: [push] },
    },
    [
      ["dawn", "crew", 1],
      ["dusk", "crew", 10],
    ],
  );
  const actingCrew = {
    ...state,
    entities: state.entities.map((entity) =>
      entity.objectId === "dawn"
        ? { ...entity, actor: { integratedAt: state.simulationTime, meters: [] } }
        : entity,
    ),
  };
  expect(here(actingCrew).choices).toEqual([]);
  const done = here(state).commit();
  expect(done.left).toMatchObject({ quantity: 1, outcome: "wipeout" });
  expect(done.right.after.supplies).toBe(3);
  expect(done.state.entities.find((e) => e.objectId === "dawn")?.resource?.quantity).toBe(0);
  expect(here(done.state).choices).toEqual([]);
});

it("a street scuffle ends with flight and surrender instead of wiping out either side", async () => {
  const { state, here } = await encounter(
    {
      id: "square",
      left: {
        kind: "crowd",
        orders: [push],
        retreat: { atMost: 3, outcome: "flee", opponentSupplies: 0 },
      },
      right: {
        kind: "watch",
        orders: [push],
        retreat: { atMost: 3, outcome: "surrender", opponentSupplies: 1 },
      },
    },
    [
      ["mob", "crowd", 5],
      ["patrol", "watch", 5],
    ],
  );
  const done = here(state).commit();
  expect(done.left).toMatchObject({
    quantity: 3,
    outcome: "flee",
    after: { fledFrom: "zone", supplies: 1 },
  });
  expect(done.right).toMatchObject({
    quantity: 3,
    outcome: "surrender",
    after: { surrendered: true },
  });
  expect(here(done.state).choices).toEqual([]);
});

it("bounds clash suggestions while allowing an unlisted pair and orders", async () => {
  const orders = Array.from({ length: 8 }, (_, i) => ({ ...stand, id: `hold-${i}` }));
  const { state, here } = await encounter(
    {
      id: "field",
      left: { kind: "guard", orders },
      right: { kind: "rider", orders },
    },
    [
      ["spent", "guard", 1],
      ["red", "guard", 25],
      ["blue", "rider", 22],
      ["grey", "rider", 15],
    ],
  );
  const scene = here(state);
  expect(scene.choices).toHaveLength(64);
  expect(scene.choices.every((c) => c.left === "red" && c.right === "blue")).toBe(true);
  const id = JSON.stringify(["field", "red", "grey", "hold-7", "hold-7"]);
  expect(scene.prepare(id)).toMatchObject({
    ok: true,
    says: expect.stringContaining("losses 3 (stand) and 5 (stand)"),
  });
  expect(scene.commit(id).right).toMatchObject({ objectId: "grey", quantity: 5, order: "hold-7" });
});
