// test-tier: 0
// test-seconds: 3
// test-claim: Mending pays from a resident's till only on completion, including journal replay.

import { expect, it } from "vitest";
import { chairInputs, chairSource } from "../../simulator/test/damage-inputs.js";
import { type Json, sha256Hex } from "../../simulator/test/fixtures/lamp-hall.js";
import { editVisitorPolicy } from "../../simulator/test/fixtures/winnability.js";
import { decodeResource, encodeResource } from "../../world-pack-sdk/src/index.js";
import { living } from "./living-lighthouse.js";

async function workshop() {
  const source = await chairSource({ visitors: { maximum: 2 } });
  const { manifest, resources } = source;
  const read = (path: string) => decodeResource(resources[path]!, path) as Json;
  const path = "policies/behavior.json";
  const { policy } = read(path);
  policy.amounts = {
    schemaVersion: 1,
    kinds: [
      {
        kind: "cake",
        one: "cake",
        many: "cakes",
        mass: 1,
        splits: true,
        archetypeId: "beacon.larder-kind@1",
      },
    ],
  };
  policy.shops = {
    schemaVersion: 1,
    money: "cake",
    listings: [],
    playerOffers: [
      {
        id: "repair",
        purpose: "wages",
        name: "Mend the desk",
        service: "mend",
        targetId: "beacon.desk",
        actorId: "beacon.master",
        tillId: "beacon.till",
        amount: 2,
      },
    ],
  };
  resources[path] = encodeResource({ ...read(path), policy });
  manifest.policies.find((row: Json) => row.path === path).sha256 = await sha256Hex(
    resources[path],
  );
  const purse = "archetypes/larder.json";
  const definition = read(purse);
  definition.components["clockgrove.resource"].state.kind = "cake";
  definition.components["clockgrove.containment"] =
    read("archetypes/hammer.json").components["clockgrove.containment"];
  resources[purse] = encodeResource(definition);
  manifest.archetypes.find((row: Json) => row.path === purse).sha256 = await sha256Hex(
    resources[purse],
  );
  const till = "actors/till.json";
  resources[till] = encodeResource({
    ...read("actors/larder.json"),
    id: "beacon.till",
    placement: read("actors/master.json").placement,
  });
  manifest.actors.push({
    id: "beacon.till",
    version: 1,
    path: till,
    sha256: await sha256Hex(resources[till]),
  });
  return editVisitorPolicy(source, (visitor) => ({
    ...visitor,
    mobility: {
      ...visitor.mobility,
      archetypes: [
        ...visitor.mobility!.archetypes,
        { id: "beacon.larder-kind", mobility: "world" },
      ],
    },
  }));
}

it("pays only for a completed mend without a delivery", async () => {
  const world = await living(await workshop());
  await world.join("ada");
  const balances = () =>
    ["beacon.till", "beacon.larder"].map((id) => world.thing(id)?.resource?.quantity);
  const [hammer, hit] = chairInputs;
  await world.play(["ada", hammer]);
  for (const action of [hit, hit])
    expect((await world.act("ada", "visitor.use", { action })).refusal).toBeUndefined();
  const mend = {
    kind: "mend",
    targetId: "beacon.desk",
    toolId: "beacon.hammer",
    materialId: "beacon.chair.piece-1",
  };
  const repair = () => world.act("ada", "visitor.use", { action: mend });
  expect((await repair()).code).toBe("stall-unavailable");
  expect(world.thing(mend.materialId)).toBeDefined();
  expect(balances()).toEqual([3, 3]);
  expect(
    (
      await world.act("ada", "visitor.mobility", {
        action: { kind: "pickup", objectId: "beacon.larder" },
      })
    ).refusal,
  ).toBeUndefined();
  expect(
    (
      await world.act("ada", "visitor.commons", {
        action: {
          kind: "shop-work",
          offerId: "repair",
          unitPrice: 2,
          purseId: "beacon.larder",
          goodsId: "beacon.hammer",
        },
      })
    ).refusal,
  ).toBeDefined();
  expect(balances()).toEqual([3, 3]);
  expect((await repair()).refusal).toBeUndefined();
  expect(world.thing(mend.targetId)?.damage?.mended).toBe(true);
  expect(world.thing(mend.materialId)).toBeUndefined();
  expect(balances()).toEqual([1, 5]);
  expect((await repair()).refusal).toBeDefined();
  expect(balances()).toEqual([1, 5]);
});
