// test-tier: 0
// test-seconds: 1
// test-claim: A dock robot buys fuel on the seller's trust terms and cannot trade past a refusal.
import { DEFAULT_DEED_POLICY } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { DEFAULT_RELATIONSHIP_POLICY } from "../src/cognition/relationships.js";
import { workOptions } from "../src/systems/utility/work.js";
import { ordinaryRefusal } from "../src/world/containment.js";
import { paymentRefusal } from "../src/world/payments.js";
import { withDealEvidence } from "../src/world/prices.js";
import { utilitySample, WITH } from "./decisions.scenario.js";
import { scenarioInput } from "./weather-needs.scenario.js";

it("buys fuel at the dock rate and declines even a favourable swap under refusal", async () => {
  const sample = utilitySample(
    WITH({
      actors: [
        ["pilot", null],
        ["robot", null],
      ],
      items: [],
      scripted: [],
    }),
  );
  const { policy } = sample.pack;
  policy.amounts = {
    schemaVersion: 1,
    kinds: ["credit", "fuel"].map((kind) => ({
      kind,
      one: kind,
      many: kind,
      mass: 1,
      splits: true,
      archetypeId: "reference.bowl@1",
    })),
  };
  policy.shops = {
    schemaVersion: 1,
    money: "credit",
    listings: [{ actorId: "pilot", stockId: "pump", unitPrice: 6, tillId: "till" }],
    trustTerms: [{ from: 0, refuse: true }, { from: 3000 }, { from: 8000, price: -1 }],
  };
  policy.trading = { schemaVersion: 1 };
  policy.utility.work = {
    schemaVersion: 1,
    reach: 1,
    weight: 5000,
    turnMs: "1000",
    restMs: "1000",
    kinds: [
      { kind: "refuel", words: "buy fuel", act: "shop.pay", urgency: 9000 },
      { kind: "swap", words: "trade", act: "trade.accept", urgency: 8000 },
    ],
    residents: [
      {
        actorId: "robot",
        tasks: ["refuel", "swap"],
        goods: { worth: { fuel: 5, credit: 1 }, keeps: { fuel: 1, credit: 0 } },
      },
    ],
  };
  const { entities } = sample.initialState;
  sample.initialState.trades = [];
  for (const actor of entities) actor.containment = { kind: "persona-inventory", capacity: 8 };
  for (const [objectId, kind, quantity, containerId] of [
    ["pump", "fuel", 3, "pilot"],
    ["till", "credit", 0, "pilot"],
    ["tank", "fuel", 0, "robot"],
    ["wallet", "credit", 5, "robot"],
  ])
    entities.push({
      objectId,
      archetypeId: "reference.bowl@1",
      pose: entities[0].pose,
      spaceId: entities[0].spaceId,
      containment: { kind: "object", capacity: 1, containerId },
      resource: { kind, quantity },
    });
  const input = await scenarioInput(sample);
  const { state } = input.partition;
  const rate = (sellerTrust: number, buyerTrust: number) =>
    withDealEvidence(input.pack.pack.policy, {
      policy: {
        ...DEFAULT_RELATIONSHIP_POLICY,
        relationships: true,
        initialTrust: new Map([
          ["pilot", new Map([["robot", sellerTrust]])],
          ["robot", new Map([["pilot", buyerTrust]])],
        ]),
      },
      beliefs: [],
      relationships: [],
      deeds: DEFAULT_DEED_POLICY,
    });
  const installed = rate(8000, 3000);
  const robot = state.entities.find((row) => row.objectId === "robot")!;
  const sellerRefuses = rate(2999, 3000);
  const buyerRefuses = rate(3000, 2999);
  function options(world: WorldState, terms = installed) {
    return workOptions(
      world,
      robot,
      robot.pose.coordinates,
      state.simulationTime,
      terms,
      () => true,
      () => true,
      false,
      undefined,
      new Map(),
    ).map((option) => option.command);
  }
  const buys = options(state);
  expect(buys).toMatchObject([{ type: "shop.pay", payload: { payeeId: "pilot", unitPrice: 5 } }]);
  expect(paymentRefusal(installed, state, { ...buys[0]!.payload, unitPrice: 4 }, "robot")).toBe(
    "payload.unitPrice",
  );
  expect(options(state, sellerRefuses)).toEqual([]);
  const offer = {
    tradeId: "swap",
    actorId: "pilot",
    toActorId: "robot",
    receiveObjectId: "till",
    give: { kind: "fuel", objectId: "pump", quantity: 1 },
    want: { kind: "credit", objectId: "wallet", quantity: 1 },
  };
  const open = {
    ...state,
    trades: [{ ...offer, deadline: 1000n as WorldState["simulationTime"] }],
  };
  expect(options(open)).toContainEqual(expect.objectContaining({ type: "trade.accept" }));
  expect(options(open, buyerRefuses)).toMatchObject([
    { type: "trade.decline", payload: { tradeId: "swap" } },
  ]);
  expect(ordinaryRefusal(installed, state, "trade.offer", offer, "pilot")).toBeUndefined();
  expect(ordinaryRefusal(sellerRefuses, state, "trade.offer", offer, "pilot")).toBe(
    "payload.toActorId",
  );
  expect(
    ordinaryRefusal(
      buyerRefuses,
      open,
      "trade.accept",
      { actorId: "robot", tradeId: "swap", receiveObjectId: "tank" },
      "robot",
    ),
  ).toBe("payload.tradeId");
});
