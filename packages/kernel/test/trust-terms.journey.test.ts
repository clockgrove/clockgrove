// test-tier: 0
// test-seconds: 1
// test-claim: A port cooper settles the visitor's current terms using only its own directed trust and testimony.
import {
  type BeliefRevisedPayload,
  DEFAULT_DEED_POLICY,
  decodeBeliefRevised,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import { expect, it } from "vitest";
import {
  DEFAULT_BELIEF_POLICY,
  DEFAULT_RELATIONSHIP_POLICY,
  deedIdOf,
  hearDeed,
  personalAmount,
  reviseDeedBelief,
  shopPrice,
  withDealEvidence,
} from "../src/index.js";
import { decideStall, shopStockTag } from "../src/visitor/families/shops.js";
import { shop } from "./shop.scenario.js";

const personaId = "smuggler" as WorldPersonaId;
const bands = [
  { from: 0, price: 2, purchase: -2, wages: -1, rent: 3 },
  { from: 3000 },
  { from: 8000, price: -1 },
] as const;
async function port(supply = 2) {
  const { template, state } = await shop({ supply });
  const policy = template.pack.pack.policy;
  const listing = { ...policy.shops!.listings[0]!, tillId: "till" };
  const shops = { ...policy.shops!, listings: [listing], trustTerms: bands };
  const terms = (strangerTrust: number, beliefs: BeliefRevisedPayload[] = []) =>
    withDealEvidence(
      { ...policy, shops },
      {
        policy: { ...DEFAULT_RELATIONSHIP_POLICY, strangerTrust },
        relationships: [],
        beliefs,
        deeds: DEFAULT_DEED_POLICY,
      },
    );
  return { terms, state, listing };
}

it("applies inclusive bands to voted prices after replacement cost and to each posted amount", async () => {
  const { terms, state, listing } = await port();
  expect(
    [2999, 3000, 8000].map((n) => shopPrice(terms(n), state, "stock", personaId)?.unitPrice),
  ).toEqual([8, 6, 5]);
  const base = { actorId: "cooper", amount: 6, tillId: "till", name: "cargo", id: "cargo" };
  expect(
    (
      [
        { ...base, purpose: "purchase", receiveId: "stock" },
        { ...base, purpose: "wages", receiveId: "stock" },
        { ...base, purpose: "rent" },
      ] as const
    ).map((offer) => personalAmount(terms(2999), state, offer, personaId).amount),
  ).toEqual([4, 5, 9]);
  const scarce = await port(1);
  const policy = scarce.terms(8000);
  const quote = (unitPrice: number, equalTerms?: true) =>
    shopPrice(
      {
        ...policy,
        shops: {
          ...policy.shops,
          listings: [
            {
              ...listing,
              unitPrice,
              ...(equalTerms && { equalTerms }),
              bySetting: { settingId: "port", amounts: { high: 10 } },
            },
          ],
        },
      },
      scarce.state,
      "stock",
      personaId,
    );
  expect(quote(6)).toMatchObject({ unitPrice: 8, cost: 2, premium: 1 });
  expect(quote(6, true)?.unitPrice).toBe(9);
  const voted = {
    ...scarce.state,
    commons: { ...scarce.state.commons!, settings: [{ settingId: "port", optionId: "high" }] },
  };
  const changed = {
    ...policy,
    shops: {
      ...policy.shops,
      listings: [{ ...listing, bySetting: { settingId: "port", amounts: { high: 10 } } }],
    },
  };
  expect(shopPrice(changed, voted, "stock", personaId)?.unitPrice).toBe(12);
  expect(personalAmount(terms(8000), state, { ...listing, unitPrice: 1 }, personaId).amount).toBe(
    1,
  );
  const refused = {
    ...policy,
    shops: { ...policy.shops, trustTerms: [{ from: 0, refuse: true }] as const },
  };
  expect(shopPrice(refused, state, "stock", personaId)).toBeUndefined();
  expect(
    shopPrice(
      { ...refused, shops: { ...refused.shops, listings: [{ ...listing, equalTerms: true }] } },
      state,
      "stock",
      personaId,
    )?.unitPrice,
  ).toBe(6);
});

function report(holder: string, trust: number) {
  const observed = hearDeed(
    {
      speakerId: "informant",
      deedId: deedIdOf("port", "theft"),
      kind: "took",
      claim: { at: 0, thingId: "cargo", doer: { personId: personaId } },
    },
    0,
    trust,
    7500,
    undefined,
  );
  return decodeBeliefRevised(
    reviseDeedBelief(
      [],
      {
        episodeId: "episode:theft",
        simulationTime: 0,
        provenance: { sources: [{ kind: "perception", id: "perception:theft", revision: 1 }] },
      },
      holder,
      observed,
      DEFAULT_BELIEF_POLICY,
      { worldId: "port", timelineId: "live" },
    )!.payload,
  );
}

it("reprices only believed theft, without naming a teller, and refuses a stale purchase atomically", async () => {
  const { terms, state } = await port();
  const told = report("cooper", 5000);
  const now = terms(5000, [told]);
  const price = (...beliefs: BeliefRevisedPayload[]) =>
    shopPrice(terms(5000, beliefs), state, "stock", personaId)?.unitPrice;
  expect([
    price(),
    price(report("guard", 5000)),
    price(report("cooper", 1000)),
    price(told),
    price({ ...told, status: "contradicted" }),
  ]).toEqual([6, 6, 6, 8, 6]);
  const quote = shopPrice(now, state, "stock", personaId)!;
  expect(quote.reason).toContain("what I believe");
  expect(JSON.stringify(quote)).not.toContain("informant");
  expect(shopPrice(now, state, "stock", "other")?.unitPrice).toBe(6);
  expect(
    shopPrice(
      now,
      { ...state, simulationTime: 604800000n as typeof state.simulationTime },
      "stock",
      personaId,
    )?.unitPrice,
  ).toBe(6);
  const entities = state.entities.map((e) => {
    if (!["wallet", "basket", "till"].includes(e.objectId)) return e;
    const { containerId, ...containment } = e.containment!;
    return {
      ...e,
      containment,
      heldBy:
        e.objectId === "till"
          ? {
              kind: "character" as const,
              objectId: state.entities.find((row) => row.objectId === "cooper")!.objectId,
            }
          : { kind: "persona" as const, personaId },
    };
  });
  const current = {
    state: { ...state, entities },
    possessions: entities.flatMap(({ heldBy, objectId }) =>
      heldBy ? [{ holder: heldBy, objectId }] : [],
    ),
  };
  const buy = (unitPrice: number) =>
    decideStall(
      now,
      { spaces: [], entities: [], spaceDefinitions: [], facts: [] } as unknown as Parameters<
        typeof decideStall
      >[1],
      current,
      { personaId, spaceId: entities[0]!.spaceId },
      {
        kind: "shop-buy",
        stockId: "stock",
        goodsId: "basket",
        purseId: "wallet",
        stockTag: shopStockTag("salt", "stock", 3),
        unitPrice,
      },
      "salt",
    );
  expect(buy(6)).toEqual({
    ok: false,
    code: "stall-unavailable",
    reason: "The stock or price changed. The posted price is now 8 shell.",
  });
  const paid = buy(quote.unitPrice);
  expect(paid).toMatchObject({ ok: true, fact: { unitPrice: 8 } });
  const balances = (rows: typeof state.entities) =>
    ["wallet", "till", "stock", "basket"].map(
      (id) => rows.find((e) => e.objectId === id)?.resource?.quantity,
    );
  expect(balances(entities)).toEqual([30, 0, 3, 0]);
  expect(paid.ok && balances(paid.state.entities)).toEqual([22, 8, 2, 1]);
});
