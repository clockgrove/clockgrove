import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { type Json, sha256Hex } from "../test/fixtures/lamp-hall.js";
import type { SharedPack } from "./shared-world.js";

export async function economy({ source, policy, visitor, money, station }: SharedPack) {
  const { manifest, resources } = source;
  const read = (path: string) => decodeResource(resources[path]!, path) as Json;
  async function add(field: string, doc: Json, path = `${field}/${doc.id}.json`) {
    const bytes = encodeResource(doc);
    resources[path] = bytes;
    const entry = manifest[field].find((e: Json) => e.path === path);
    const sha256 = await sha256Hex(bytes);
    if (entry) entry.sha256 = sha256;
    else manifest[field].push({ id: doc.id, path, version: 1, sha256 });
  }
  const [store, shop, home, input, output] = station
    ? (["orb.dock", "orb.lab", "orb.berth", "gauze", "dressing"] as const)
    : (["abb.hives", "abb.kitchen", "abb.cells", "honey", "cake"] as const);
  const maker = "crew.maker",
    buyer = "crew.buyer";
  const sight = read("policies/perception.json");
  sight.actors.push(maker, buyer);
  await add("policies", sight, "policies/perception.json");
  const room = read("spaces/hall.json");
  for (const id of [store, shop, home]) {
    const frameId = `frame-${id}`;
    await add("spaces", {
      ...room,
      id,
      frame: { ...room.frame, frameId },
      regions: [{ ...room.regions[0], regionId: `floor-${id}`, frameId }],
    });
    const exits = (id === shop ? [store, home, "beacon.hall"] : [shop]).map((to) => ({
      name: to.split(".")[1],
      to,
    }));
    visitor.spaces.push({ id, name: id, description: id, exits });
    policy.ownership.open.push(id);
  }
  visitor.spaces
    .find((s: Json) => s.id === "beacon.hall")
    .exits.push({ name: shop.split(".")[1], to: shop });
  const component = (type: string, state: Json) => ({ type, version: 1, state });
  async function place(
    id: string,
    space: string,
    kind?: string,
    quantity = 0,
    containerId?: string,
  ) {
    const archetype = { id: `${id}-kind`, version: 1 };
    const type = kind ? "clockgrove.resource" : "clockgrove.actor";
    const components = {
      ...(!kind && {
        "clockgrove.conversation-mode": component("clockgrove.conversation-mode", {
          mode: "cognitive",
        }),
      }),
      "clockgrove.containment": component("clockgrove.containment", {
        kind: kind ? "object" : "persona-inventory",
        capacity: 4,
      }),
      ...(kind !== "bed" && {
        [type]: component(type, kind ? { kind, quantity } : { meters: [], integratedAt: 0n }),
      }),
    };
    await add("archetypes", { ...archetype, traits: [], components });
    await add("actors", {
      ...read("actors/larder.json"),
      id,
      archetype,
      placement: { space: { id: space, version: 1 }, coordinates: [0n, 0n] },
    });
    visitor.entities.push({
      id,
      name: id,
      description: id,
      ...(!kind && { manner: { home: id === maker ? store : home } }),
    });
    if (containerId) {
      visitor.mobility.archetypes.push({ id: archetype.id, mobility: "world" });
      manifest.seedCommands.push({
        key: id,
        type: "containment.put",
        version: 1,
        payload: { schemaVersion: 1, objectId: id, containerId },
      });
    }
  }
  await place(maker, store);
  await place(buyer, home);
  await place("crew.bunk", store, "bed");
  await place("crew.bed", home, "bed");
  await place("crew.reserve", "beacon.store", input, 12);
  await place("crew.supply", store, input, 3);
  await place("crew.bag", store, input, 0, maker);
  await place("crew.stock", shop, output, 1);
  await place("crew.till", store, money, 0, maker);
  await place("crew.cash", home, money, 80, buyer);
  await place("crew.basket", home, output, 0, buyer);
  const { amounts } = policy;
  for (const [kind, pile] of [
    [input, "bag"],
    [output, "basket"],
  ] as const)
    amounts.kinds.push({
      kind,
      one: kind,
      many: `${kind}s`,
      mass: 1,
      splits: true,
      archetypeId: `crew.${pile}-kind@1`,
    });
  (amounts.recipes ??= []).push({
    id: "craft",
    name: output,
    uses: [{ kind: input, quantity: 1 }],
    makes: { kind: output, quantity: 2 },
  });
  const minute = 60000n,
    day = 60n * minute;
  policy.processes = [
    {
      id: "shipment",
      principalId: "supplier",
      firstAtMs: 6n * day,
      periodMs: 10n * day,
      command: {
        type: "resource.transfer",
        payload: {
          schemaVersion: 1,
          fromObjectId: "crew.reserve",
          toObjectId: "crew.supply",
          kind: input,
          quantity: 12,
        },
      },
    },
  ];
  policy.shops.listings.push({
    actorId: maker,
    stockId: "crew.stock",
    tillId: "crew.till",
    unitPrice: 2,
    pricing: {
      inputId: "crew.supply",
      lowAt: 0,
      replacementCost: station ? 3 : 2,
      premium: 1,
      beliefRef: "scripted:delivery",
      reason: "I doubt the shipment will arrive.",
    },
  });
  const work = policy.utility.work;
  work.kinds.push(
    {
      kind: "craft",
      words: `making ${output}`,
      act: "amount.make",
      targetObjectId: "crew.stock",
      fromObjectIds: ["crew.bag"],
      intoObjectId: "crew.stock",
      recipeId: "craft",
      times: 1,
      urgency: 9000,
      hours: { startMs: 2n * minute, endMs: 19n * minute },
    },
    {
      kind: "purchase",
      words: `buying ${output}`,
      act: "shop.pay",
      urgency: 9000,
      hours: { startMs: 15n * minute, endMs: 21n * minute },
    },
  );
  work.residents.push(
    {
      actorId: buyer,
      tasks: ["purchase"],
      sellerObjectIds: [maker],
      restObjectId: "crew.bed",
      goods: { worth: { [output]: 8, [money]: 1 }, keeps: { [output]: 20, [money]: 1 } },
    },
    { actorId: maker, tasks: ["craft"], restObjectId: "crew.bunk" },
  );

  // The hall staff use a separate store in the gallery.
  const goods = station ? "filter" : "candle";
  const material = station ? "mesh" : "wax";
  await place("crew.material", "beacon.gallery", material, 30);
  await place("crew.products", "beacon.gallery", goods, 0);
  amounts.kinds.push({
    kind: material,
    one: material,
    many: material,
    mass: 1,
    splits: true,
    archetypeId: "crew.material-kind@1",
  });
  amounts.recipes.push({
    id: "finish",
    name: goods,
    uses: [{ kind: material, quantity: 1 }],
    makes: { kind: goods, quantity: 1 },
  });
  policy.ownership.open.push("beacon.gallery");
  policy.ownership.open.sort();
  for (const name of ["pilot", "keeper"]) {
    const path = "archetypes/" + name + ".json";
    const doc = read(path);
    doc.traits = [];
    doc.components["clockgrove.actor"] = component("clockgrove.actor", {
      meters: [],
      integratedAt: 0n,
    });
    await add("archetypes", doc, path);
  }
  work.kinds.push({
    kind: "finish",
    words: "Making " + goods,
    act: "amount.make",
    targetObjectId: "crew.products",
    fromObjectIds: ["crew.material"],
    intoObjectId: "crew.products",
    recipeId: "finish",
    times: 1,
    urgency: 9000,
    hours: { startMs: 23n * minute, endMs: 29n * minute },
  });
  work.kinds.sort((a: Json, b: Json) => a.kind.localeCompare(b.kind));

  for (const actorId of ["beacon.master", "beacon.pilot", "beacon.porter"]) {
    const person = visitor.entities.find((e: Json) => e.id === actorId);
    person.manner = { ...person.manner, home: "beacon.hall" };
    work.residents.push({
      actorId,
      tasks: actorId === "beacon.master" ? ["buy", "finish"] : ["finish"],
      restObjectId: "beacon.desk",
    });
  }
  work.residents.sort((a: Json, b: Json) => a.actorId.localeCompare(b.actorId));
}
