// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 3
// test-claim: Rescue, mending and watering pay from a resident's till only on completion, including journal replay.
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadPack, WORLDS_ROOT } from "../../simulator/test/conformance/pack-source.js";
import { chairInputs, chairSource } from "../../simulator/test/damage-inputs.js";
import { type Json, sha256Hex } from "../../simulator/test/fixtures/lamp-hall.js";
import { editVisitorPolicy } from "../../simulator/test/fixtures/winnability.js";
import { decodeResource, encodeResource } from "../../world-pack-sdk/src/index.js";
import { living, PLAYERS } from "./living-lighthouse.js";

async function workshop(service: "mend" | "plot-water" | "rescue") {
  const rescue = service === "rescue";
  const garden = service === "plot-water";
  const source = garden
    ? (await loadPack(join(WORLDS_ROOT, "wickerfold"))).source
    : await chairSource(
        { maximumPlayers: 2 },
        rescue ? [{ subject: "visitor", fact: "hands", value: 4, status: "confirmed" }] : [],
      );
  const { manifest, resources } = source;
  const read = (path: string) => decodeResource(resources[path]!, path) as Json;
  const path = "policies/behavior.json";
  const { policy } = read(path);
  const account = garden ? "satchel" : "larder";
  const resident = read(garden ? "actors/players/tamsin.json" : "actors/master.json");
  if (rescue) {
    resident.id = "beacon.warden";
    resident.placement.space.id = "beacon.gallery";
    const path = "actors/warden.json";
    resources[path] = encodeResource(resident);
    manifest.actors.push({
      id: resident.id,
      version: 1,
      path,
      sha256: await sha256Hex(resources[path]),
    });
  }
  const purseActor = read(`actors/${account}.json`);
  policy.amounts = {
    schemaVersion: 1,
    kinds: [
      {
        kind: "cake",
        one: "cake",
        many: "cakes",
        mass: 1,
        splits: true,
        archetypeId: `${purseActor.archetype.id}@1`,
      },
    ],
  };
  if (rescue) policy.trading = { schemaVersion: 1 };
  policy.shops = {
    schemaVersion: 1,
    money: "cake",
    listings: [],
    playerOffers: [
      {
        id: "service",
        purpose: "wages",
        name: rescue ? "Bring the keeper out" : garden ? "Water the bed" : "Mend the desk",
        when: rescue
          ? { is: "thing-in", thing: "beacon.master", space: "beacon.gallery" }
          : { is: "acted", act: service, thing: garden ? "wick.crop-green-1" : "beacon.desk" },
        actorId: resident.id,
        tillId: "shop.till",
        amount: 2,
      },
    ],
  };
  resources[path] = encodeResource({ ...read(path), policy });
  manifest.policies.find((row: Json) => row.path === path).sha256 = await sha256Hex(
    resources[path],
  );
  const purse = `archetypes/${account}.json`;
  const definition = read(purse);
  definition.components["clockgrove.resource"].state.kind = "cake";
  if (!garden)
    definition.components["clockgrove.containment"] =
      read("archetypes/hammer.json").components["clockgrove.containment"];
  resources[purse] = encodeResource(definition);
  manifest.archetypes.find((row: Json) => row.path === purse).sha256 = await sha256Hex(
    resources[purse],
  );
  const till = "actors/till.json";
  resources[till] = encodeResource({
    ...purseActor,
    id: "shop.till",
    placement: resident.placement,
  });
  manifest.actors.push({
    id: "shop.till",
    version: 1,
    path: till,
    sha256: await sha256Hex(resources[till]),
  });
  if (garden)
    return editVisitorPolicy(source, (visitor) => ({
      ...visitor,
      entities: visitor.entities.map((item) =>
        item.id === "wick.can-green-1" ? { ...item, name: "Rain Jug", article: "a" } : item,
      ),
    }));
  return editVisitorPolicy(source, (visitor) => ({
    ...visitor,
    ...(rescue && {
      carrying: true as const,
      spaces: visitor.spaces.map(({ denyEntry: _, ...space }) => space),
      entities: visitor.entities.map((entity) =>
        entity.id === "beacon.master"
          ? { ...entity, manner: { heeds: ["lift" as const] } }
          : entity,
      ),
    }),
    mobility: {
      ...visitor.mobility,
      archetypes: [
        ...visitor.mobility!.archetypes.map((item) =>
          rescue && item.id === "beacon.chest-kind"
            ? { ...item, mobility: "world" as const }
            : item,
        ),
        { id: "beacon.larder-kind", mobility: "world" },
      ],
    },
  }));
}

it("pays only for a completed mend without a delivery", async () => {
  const world = await living(await workshop("mend"));
  await world.join("ada");
  const balances = () =>
    ["shop.till", "beacon.larder"].map((id) => world.thing(id)?.resource?.quantity);
  const [hammer, hit] = chairInputs;
  await world.play(["ada", hammer]);
  expect((await world.act("ada", "visitor.use", { action: hit })).refusal).toBeUndefined();
  const confirm = async (action: object) => {
    const warning = await world.act("ada", "visitor.use", { action });
    expect(warning.code).toBe("confirmation-required");
    expect(warning.events).toEqual([]);
    expect(balances()).toEqual([3, 3]);
    const accepted = await world.act("ada", "visitor.use", {
      action,
      confirmCommandId: warning.commandId,
    });
    expect(accepted.refusal).toBeUndefined();
  };
  await confirm(hit);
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
          offerId: "service",
          unitPrice: 2,
          purseId: "beacon.larder",
          goodsId: "beacon.hammer",
        },
      })
    ).refusal,
  ).toBeDefined();
  expect(balances()).toEqual([3, 3]);
  await confirm(mend);
  expect(world.thing(mend.targetId)?.damage?.mended).toBe(true);
  expect(world.thing(mend.materialId)).toBeUndefined();
  expect(balances()).toEqual([1, 5]);
  expect((await repair()).refusal).toBeDefined();
  expect(balances()).toEqual([1, 5]);
});

it("pays per watering of the named crop and replays the pour with its wage", async () => {
  const world = await living(await workshop("plot-water"));
  await world.join("ada");
  const plotId = "wick.plot-green-1";
  const water = (quantity: number) =>
    world.act("ada", "visitor.commons", { action: { kind: "plot-water", plotId, quantity } });
  const counts = () =>
    ["wick.can-green-1", "shop.till", "wick.satchel"].map(
      (id) => world.thing(id)?.resource?.quantity,
    );
  expect(
    (
      await world.act("ada", "visitor.mobility", {
        action: { kind: "pickup", objectId: "wick.satchel" },
      })
    ).refusal,
  ).toBeUndefined();
  expect(
    (await world.act("ada", "visitor.commons", { action: { kind: "plot-claim", plotId } })).refusal,
  ).toBeUndefined();
  await world.join("bo");
  const claim = await world.act("bo", "visitor.commons", {
    action: { kind: "plot-claim", plotId },
  });
  expect(claim.append.projectionDelta).toMatchObject({
    refusal: { code: "held", rule: "Unclaimed plot" },
  });
  expect((await water(11)).refusal).toMatchObject({
    code: "short",
    reason:
      "A Rain Jug at The Stile bed, an open quickcress plot on the green holds less than that.",
  });
  expect(counts()).toEqual([10, 6, 6]);
  expect((await water(4)).refusal).toBeUndefined();
  expect(counts()).toEqual([6, 4, 8]);
});

it("pays the visitor who brings the keeper out, once on reaching safety", async () => {
  const world = await living(await workshop("rescue"));
  await world.join("ada");
  const balances = () =>
    ["shop.till", "beacon.larder"].map((id) => world.thing(id)?.resource?.quantity);
  expect(
    (
      await world.act("ada", "visitor.mobility", {
        action: { kind: "pickup", objectId: "beacon.larder" },
      })
    ).refusal,
  ).toBeUndefined();
  const warden = world.thing("beacon.warden")!.objectId;
  world.set((state) => ({
    ...state,
    entities: state.entities.map((thing) =>
      thing.objectId === "shop.till"
        ? { ...thing, heldBy: { kind: "character", objectId: warden } }
        : thing,
    ),
  }));
  world.offer({
    tradeId: "swap",
    actorId: warden,
    toPersonaId: PLAYERS.ada,
    give: { objectId: "shop.till", kind: "cake", quantity: 2 },
    want: { objectId: "beacon.larder" },
  });
  expect(
    (
      await world.act("ada", "visitor.commons", {
        action: { kind: "lift", objectId: "beacon.chest", personId: "beacon.master" },
      })
    ).refusal,
  ).toBeUndefined();
  expect(balances()).toEqual([3, 3]);
  expect(world.state().trades).toHaveLength(1);
  const rescue = await world.act("ada", "visitor.move", { exit: "north" });
  expect(rescue.refusal).toBeUndefined();
  expect(rescue.told.filter(({ type }) => type === "trade.lapsed")).toMatchObject([
    { payload: { tradeId: "swap", reason: "goods" } },
  ]);
  expect(world.state().trades).toEqual([]);
  expect(world.thing("beacon.master")?.spaceId).toBe("beacon.gallery");
  expect(balances()).toEqual([1, 5]);
  expect(
    (
      await world.act("ada", "visitor.commons", {
        action: { kind: "let-go" },
      })
    ).refusal,
  ).toBeUndefined();
  expect(balances()).toEqual([1, 5]);
});
