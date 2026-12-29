// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 1
// test-claim: A pack prices stock, pays the seller without a till and refuses invalid shop terms.
import { decodeOpaqueId } from "@clockgrove/contracts";
import { createWorldState, withEntities } from "@clockgrove/domain";
import { applyStallFact, decideStall, shopStockTag } from "@clockgrove/kernel";
import { validateWorldPack } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { createSimulatorPackPorts, seedGenesis } from "../src/index.js";
import { type Json, sha256Hex } from "./fixtures/lamp-hall.js";
import { hall } from "./scenario/harness.js";

const listing = { actorId: "sec.parent", stockId: "sec.crate", unitPrice: 6 };
const shop = (listings: object[], money = "shell", splits = true, owner = "sec.parent") =>
  hall({
    edit: ({ docs, manifest }) => {
      const policy = (docs["policies/behavior.json"] as Json).policy;
      const counter = (docs["actors/parent.json"] as Json).placement;
      (docs["actors/crate.json"] as Json).placement = counter;
      const cash = structuredClone(docs["archetypes/pond.json"] as Json);
      cash.id = "sec.cash-kind";
      cash.components["clockgrove.resource"].state.kind = "shell";
      docs["archetypes/cash.json"] = cash;
      manifest.archetypes.push({ id: cash.id, version: 1, path: "archetypes/cash.json" });
      docs["actors/cash.json"] = {
        ...(docs["actors/pond.json"] as Json),
        id: "sec.cash",
        archetype: { id: cash.id, version: 1 },
        placement: counter,
      };
      manifest.actors.push({ id: "sec.cash", version: 1, path: "actors/cash.json" });
      policy.ownership = {
        schemaVersion: 1,
        belongings: [{ objectId: "sec.cash", owner: { kind: "character", objectId: owner } }],
      };
      policy.amounts = {
        schemaVersion: 1,
        kinds: [
          {
            kind: "shell",
            one: "shell",
            many: "shells",
            mass: 2,
            splits,
            archetypeId: "sec.cash-kind@1",
          },
        ],
      };
      policy.shops = { schemaVersion: 1, money, listings };
    },
  });

it("prices a resident's seeded stock in shells", async () => {
  const input = await shop([listing]);
  const ports = { sha256: sha256Hex };
  const pack = await validateWorldPack(input.source, createSimulatorPackPorts(ports));
  if (!pack.ok) throw new Error(JSON.stringify(pack.error));
  expect(pack.value.behaviorPolicy?.shops).toEqual({
    schemaVersion: 1,
    money: "shell",
    listings: [{ actorId: "sec.parent", stockId: "sec.crate", unitPrice: 6 }],
  });
  const seed = await seedGenesis(input, ports);
  if (!seed.ok) throw new Error(JSON.stringify(seed.error));
  expect(
    seed.value.bundle.state.entities.find((e) => e.objectId === "sec.crate")?.resource,
  ).toEqual({ kind: "food", quantity: 3 });

  await expect(shop([listing], "brass")).rejects.toThrow("policy.shops.money");
  await expect(shop([listing], "shell", false)).rejects.toThrow("policy.shops.money");
  for (const unitPrice of [1.5, Number.MAX_SAFE_INTEGER + 1])
    await expect(shop([{ ...listing, unitPrice }])).rejects.toThrow(
      "resource numbers must be safe integers",
    );
  for (const unitPrice of [0, -1])
    await expect(shop([{ ...listing, unitPrice }])).rejects.toThrow("listings.0.unitPrice");
  await expect(shop([listing, { ...listing, actorId: "sec.child" }])).rejects.toThrow(
    "listings.1.stockId",
  );
  await expect(shop([{ ...listing, actorId: "sec.absent" }])).rejects.toThrow("listings.0.actorId");
  await expect(shop([{ ...listing, stockId: "sec.child" }])).rejects.toThrow(
    "shop stock must be a resource",
  );
});

it("pays the seller without a till and rejects a pack with only someone else's money", async () => {
  const input = await shop([listing]);
  const ports = { sha256: sha256Hex };
  const pack = await validateWorldPack(input.source, createSimulatorPackPorts(ports));
  if (!pack.ok || !pack.value.behaviorPolicy) throw new Error("expected shop policy");
  const seed = await seedGenesis(input, ports);
  if (!seed.ok) throw new Error(JSON.stringify(seed.error));
  const initial = seed.value.bundle.state;
  const personaId = decodeOpaqueId("visitor", "WorldPersonaId");
  const holder = { kind: "persona", personaId } as const;
  const held = (id: string, source: string, quantity: number) => {
    const pile = initial.entities.find((row) => row.objectId === source)!;
    return {
      ...pile,
      objectId: decodeOpaqueId(id, "ObjectId"),
      heldBy: holder,
      resource: { ...pile.resource!, quantity },
    };
  };
  const purse = held("purse", "sec.cash", 9);
  const basket = held("basket", "sec.crate", 0);
  const cash = initial.entities.find((row) => row.objectId === "sec.cash")!;
  const cracked = {
    ...cash,
    objectId: decodeOpaqueId("cracked", "ObjectId"),
    damage: { cause: "crack", step: "cracked" as const },
  };
  const policy = pack.value.behaviorPolicy;
  const [account] = policy.ownership!.belongings!;
  const map = { entrySpaceId: "sec.hall", spaces: [], entities: [], spaceDefinitions: [] };
  for (const people of [["visitor"], ["visitor", "witness"]]) {
    const state = createWorldState({
      ...initial,
      visitors: people.map((id) => ({
        principalId: decodeOpaqueId(id, "PrincipalId"),
        worldMembershipId: decodeOpaqueId(id, "WorldMembershipId"),
        personaId: decodeOpaqueId(id, "WorldPersonaId"),
        spaceId: purse.spaceId,
        placedBy: decodeOpaqueId(id, "EventId"),
        turn: 1,
        discoveries: [],
        crossings: [],
      })),
      entities: withEntities(initial.entities, [
        [cracked.objectId, cracked],
        [purse.objectId, purse],
        [basket.objectId, basket],
      ]),
    });
    const result = decideStall(
      {
        ...policy,
        ownership: {
          ...policy.ownership!,
          belongings: [{ ...account!, objectId: cracked.objectId }, account!],
        },
      },
      map,
      { state, possessions: [purse, basket].map(({ objectId }) => ({ objectId, holder })) },
      { personaId, spaceId: purse.spaceId },
      {
        kind: "shop-buy",
        stockId: "sec.crate",
        unitPrice: 6,
        stockTag: shopStockTag("salt", "sec.crate", 3),
        purseId: "purse",
        goodsId: "basket",
      },
      "salt",
    );
    if (!result.ok) throw new Error(result.reason);
    expect(result.fact).toMatchObject({
      action: "shop-buy",
      actorId: "sec.parent",
      tillId: "sec.cash",
    });
    expect(
      ["purse", "sec.cash", "basket", "sec.crate", "cracked"].map(
        (id) => result.state.entities.find((row) => row.objectId === id)?.resource?.quantity,
      ),
    ).toEqual([3, 11, 1, 2, 5]);
    expect(applyStallFact(state, result.fact)).toEqual(result.state);
  }
  await expect(shop([listing], "shell", true, "sec.child")).rejects.toThrow(
    "seller-owned money pile",
  );
});
