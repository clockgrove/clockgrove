// test-tier: 1
// test-seconds: 1
// test-claim: Station and harbour votes reprice real trades, reject stale terms and require complete, payable fees.
// test-reason: Builds and seeds two packs to exercise voted prices and resident payments.
import { decodeOpaqueId } from "@clockgrove/contracts";
import { createWorldState, withEntities } from "@clockgrove/domain";
import {
  decideCommons,
  decideStall,
  shopAmount,
  shopPrice,
  shopStockTag,
} from "@clockgrove/kernel";
import { parseVisitorPolicy, validateWorldPack } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { createSimulatorPackPorts, seedGenesis } from "../src/index.js";
import { type Json, sha256Hex } from "./fixtures/lamp-hall.js";
import { hall } from "./scenario/harness.js";

const ports = { sha256: sha256Hex };
const actorId = "sec.parent";
const tillId = "sec.pond";
const stockId = "sec.crate";
const settingId = "rate";
const amounts = { usual: 2, raised: 4 };
function market(station: boolean, rates: Record<string, number> = amounts, feePile = tillId) {
  const visitors = {
    type: "clockgrove.visitor-policy",
    schemaVersion: 1,
    entrySpaceId: "sec.hall",
    spaces: [
      {
        id: "sec.hall",
        name: station ? "Space station" : "Pirate harbour",
        description: "Market.",
        exits: [],
      },
    ],
    entities: [],
    commons: {
      residentRoles: ["resident"],
      quorum: 2,
      settings: [
        {
          kind: "choice",
          id: settingId,
          name: station ? "Air price" : "Unloading wage",
          initial: "usual",
          options: [
            { id: "usual", label: "Usual" },
            { id: "raised", label: "Raised" },
          ],
        },
      ],
    },
  };
  return hall({
    edit({ docs, manifest }) {
      docs["visitors.json"] = visitors;
      for (const entry of manifest.cognitiveSeeds) delete docs[entry.path];
      manifest.cognitiveSeeds = [];
      manifest.policies.push({ id: "sec.visitors", version: 1, path: "visitors.json" });
      const policy = (docs["policies/behavior.json"] as Json).policy;
      for (const item of ["pond", "crate"])
        (docs[`actors/${item}.json`] as Json).placement = (
          docs["actors/parent.json"] as Json
        ).placement;
      const kind = (name: string, archetype: string) => {
        (docs[`archetypes/${archetype}.json`] as Json).components[
          "clockgrove.resource"
        ].state.kind = name;
        return {
          kind: name,
          one: name,
          many: name,
          mass: 1,
          splits: true,
          archetypeId: `sec.${archetype}-kind@1`,
        };
      };
      policy.ecology.perishables = [];
      policy.amounts = {
        schemaVersion: 1,
        kinds: [kind("coin", "pond"), kind(station ? "air" : "cargo", "crate")],
      };
      const bySetting = { settingId, amounts: rates };
      policy.shops = {
        schemaVersion: 1,
        money: "coin",
        listings: station ? [{ actorId, tillId, stockId, unitPrice: 2, bySetting }] : [],
        playerOffers: station
          ? []
          : [
              {
                id: "unload",
                name: "Unload",
                purpose: "wages",
                actorId,
                tillId,
                receiveId: stockId,
                amount: 2,
                bySetting,
              },
              {
                id: "buy",
                name: "Buy cargo",
                purpose: "purchase",
                actorId,
                tillId,
                receiveId: stockId,
                amount: 2,
                bySetting,
              },
              { id: "rent", name: "Berth", purpose: "rent", actorId, tillId, amount: 2, bySetting },
            ],
        stallFees: [{ tillId: feePile, amount: 2, bySetting }],
      };
    },
  }).then((input) => ({ input, map: { ...parseVisitorPolicy(visitors), spaceDefinitions: [] } }));
}

it("rejects missing setting amounts and a fee in a non-money pile", async () => {
  await expect(market(true, { usual: 2 })).rejects.toThrow("one amount for each setting option");
  await expect(market(true, amounts, stockId)).rejects.toThrow("money pile with room");
});

it("votes on air aboard the station and unloading at the harbour", async () => {
  for (const station of [true, false]) {
    const { input, map } = await market(station);
    const pack = await validateWorldPack(input.source, createSimulatorPackPorts(ports));
    const seed = await seedGenesis(input, ports);
    if (!pack.ok || !seed.ok || !pack.value.behaviorPolicy?.shops)
      throw new Error(
        JSON.stringify(!seed.ok ? seed.error : !pack.ok ? pack.error : "expected market"),
      );
    const policy = pack.value.behaviorPolicy;
    const initial = seed.value.bundle.state;
    const personaId = decodeOpaqueId("visitor", "WorldPersonaId");
    const holder = { kind: "persona", personaId } as const;
    const held = (name: string, source: string, quantity: number) => {
      const item = initial.entities.find((e) => e.objectId === source)!;
      return {
        ...item,
        objectId: decodeOpaqueId(name, "ObjectId"),
        heldBy: holder,
        resource: { ...item.resource!, quantity },
      };
    };
    const purse = held("purse", tillId, 5);
    const goods = held("goods", stockId, station ? 0 : 1);
    const roles = ["resident"];
    const actor = {
      personaId,
      spaceId: purse.spaceId,
      roles,
      visitors: [{ personaId: "mate", roles }],
    };
    const propose = decideCommons(map, initial.commons, actor, {
      kind: "propose",
      settingId,
      optionId: "raised",
    });
    if (!propose.ok) throw new Error(propose.reason);
    const vote = decideCommons(
      map,
      propose.commons,
      { ...actor, personaId: "mate" },
      { kind: "vote", proposalId: "proposal-1", choice: "yes" },
    );
    if (!vote.ok) throw new Error(vote.reason);
    const state = createWorldState({
      ...initial,
      commons: vote.commons,
      entities: withEntities(initial.entities, [
        [purse.objectId, purse],
        [goods.objectId, goods],
      ]),
    });
    const quote = (snapshot: typeof state) =>
      station
        ? shopPrice(policy, snapshot, stockId)?.unitPrice
        : shopAmount(snapshot, policy.shops!.playerOffers![0]!);
    expect([quote(initial), quote(state)]).toEqual([2, 4]);
    const current = {
      state,
      possessions: [purse, goods].map(({ objectId }) => ({ objectId, holder })),
    };
    const purchase = (unitPrice: number) =>
      decideStall(
        policy,
        map,
        current,
        actor,
        {
          unitPrice,
          purseId: "purse",
          goodsId: "goods",
          ...(station
            ? { kind: "shop-buy" as const, stockId, stockTag: shopStockTag("salt", stockId, 3) }
            : { kind: "shop-work" as const, offerId: "unload" }),
        },
        "salt",
      );
    expect(purchase(2)).toMatchObject({ ok: false, reason: expect.stringContaining("4 coin") });
    if (!station) {
      for (const action of [
        { kind: "shop-sell", offerId: "buy", goodsId: "goods" },
        { kind: "shop-rent", offerId: "rent" },
      ] as const) {
        const accept = (unitPrice: number) =>
          decideStall(policy, map, current, actor, { ...action, purseId: "purse", unitPrice });
        expect(accept(2)).toMatchObject({ ok: false, reason: expect.stringContaining("4 coin") });
        const deal = accept(4);
        if (!deal.ok) throw new Error(deal.reason);
        expect(deal.state.entities.find((e) => e.objectId === "purse")?.resource?.quantity).toBe(
          action.kind === "shop-rent" ? 1 : 9,
        );
      }
    }
    const result = purchase(4);
    if (!result.ok) throw new Error(result.reason);
    expect(
      ["purse", tillId, "goods", stockId].map(
        (id) => result.state.entities.find((e) => e.objectId === id)?.resource?.quantity,
      ),
    ).toEqual(station ? [1, 9, 1, 2] : [9, 1, 0, 4]);
  }
});
