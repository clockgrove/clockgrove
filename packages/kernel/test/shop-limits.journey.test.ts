// test-tier: 0
// test-seconds: 2
// test-claim: Shop settlements count units per person across sellers, replay and world days.
import type { ObjectId, SimTimeMs, WorldPersonaId } from "@clockgrove/contracts";
import { reduceWorldEvent, type WorldBehaviorPolicy, type WorldState } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { LiveWorld } from "../src/index.js";
import { decideStall, shopStockTag } from "../src/visitor/families/shops.js";
import { executeWorldKernel, type WorldKernelInput } from "../src/world.js";
import { containmentInput } from "./containment.scenario.js";
import { advanceInput } from "./environment.scenario.js";
import { shop } from "./shop.scenario.js";

const day = { units: 3, durationMs: 86_400_000 };
const listing = { actorId: "cooper", stockId: "stock", tillId: "till", unitPrice: 2 };
const persona = (id: string) => ({ kind: "persona" as const, personaId: id as WorldPersonaId });
const exhausted = { ok: false, reason: expect.stringContaining("86400000") };

function amount(state: WorldState, id: string) {
  return state.entities.find((row) => row.objectId === id)!.resource!.quantity;
}

async function nightMarket(shops: NonNullable<WorldBehaviorPolicy["shops"]>, stalls = false) {
  const world = await shop({ stock: 10 });
  const base = world.template.pack.pack.policy;
  const policy: WorldBehaviorPolicy = {
    ...base,
    amounts: {
      ...base.amounts!,
      kinds: base.amounts!.kinds.map((row) =>
        row.kind === "barrel" ? { ...row, kind: "soup", one: "bowl", many: "bowls" } : row,
      ),
    },
    shops,
    ...(stalls && {
      ownership: {
        schemaVersion: 1,
        belongings: ["stock", "till", "pot", "box"].map((objectId) => ({
          objectId,
          owner: persona(["stock", "till"].includes(objectId) ? "ada" : "ben"),
        })),
      },
    }),
  };
  const spaceId = world.state.entities[0]!.spaceId;
  let state: WorldState = {
    ...world.state,
    simulationTime: 50_000n as SimTimeMs,
    entities: world.state.entities.flatMap((row) => {
      if (!row.resource || row.objectId === "oak") return [row];
      const resource =
        row.resource.kind === "barrel" ? { ...row.resource, kind: "soup" } : row.resource;
      const pile = { ...row, resource, containment: { kind: "object" as const, capacity: 1 } };
      if (row.objectId === "wallet" || row.objectId === "basket")
        return ["lee", "jo"].map((id) => ({
          ...pile,
          objectId: (id + row.objectId) as ObjectId,
          heldBy: persona(id),
        }));
      return [pile, { ...pile, objectId: (row.objectId === "stock" ? "pot" : "box") as ObjectId }];
    }),
  };
  function act(id: string, action: Parameters<typeof decideStall>[4]) {
    const result = decideStall(
      policy,
      { entrySpaceId: spaceId, spaces: [], entities: [], spaceDefinitions: [] },
      { state, possessions: [] },
      { personaId: persona(id).personaId, spaceId },
      action,
      "salt",
    );
    if (result.ok) state = result.state;
    return result;
  }
  function buy(stockId = "stock", id = "lee") {
    return act(id, {
      kind: "shop-buy",
      stockId,
      goodsId: id + "basket",
      purseId: id + "wallet",
      stockTag: shopStockTag("salt", stockId, amount(state, stockId), state.quoteRevisions),
      unitPrice: 2,
    });
  }
  return {
    act,
    buy,
    balances: (...ids: string[]) => ids.map((id) => amount(state, id)),
    at(time: bigint) {
      state = { ...state, simulationTime: time as SimTimeMs };
    },
  };
}

it("shares the soup ration across sellers but keeps each guest's sales and purchases separate", async () => {
  const limit = { ...day, group: "night-soup" };
  const market = await nightMarket({
    schemaVersion: 1,
    money: "shell",
    listings: [
      { ...listing, limit },
      { actorId: "buyer", stockId: "pot", tillId: "box", unitPrice: 2, limit },
    ],
    playerOffers: [
      {
        id: "returns",
        name: "Return soup",
        actorId: "cooper",
        purpose: "purchase",
        tillId: "till",
        receiveId: "stock",
        amount: 1,
        limit: { units: 1, durationMs: 86_400_000 },
      },
    ],
  });
  expect(market.buy().ok).toBe(true);
  expect(market.buy().ok).toBe(true);
  expect(market.buy("pot").ok).toBe(true);
  expect(market.buy()).toMatchObject(exhausted);
  expect(market.buy("pot", "jo").ok).toBe(true);
  const sell = () =>
    market.act("lee", {
      kind: "shop-sell",
      offerId: "returns",
      goodsId: "leebasket",
      purseId: "leewallet",
      unitPrice: 1,
    });
  expect(sell().ok).toBe(true);
  expect(sell()).toMatchObject(exhausted);
  expect(market.balances("stock", "pot", "leebasket", "jobasket")).toEqual([9, 8, 2, 1]);
  expect(market.balances("till", "box", "leewallet", "jowallet")).toEqual([3, 4, 25, 28]);
  market.at(86_399_999n);
  expect(market.buy()).toMatchObject(exhausted);
  market.at(86_400_000n);
  expect(market.buy().ok).toBe(true);
  expect(sell().ok).toBe(true);
});

it("allows a stricter stall while counting soup from both owners against the market limit", async () => {
  const market = await nightMarket(
    { schemaVersion: 1, money: "shell", listings: [], stallLimits: [{ kind: "soup", ...day }] },
    true,
  );
  const post = { kind: "stall-post", stockId: "stock", tillId: "till", unitPrice: 2 } as const;
  expect(market.act("ada", { ...post, limit: 4 }).ok).toBe(false);
  expect(market.act("ada", { ...post, limit: 1 }).ok).toBe(true);
  expect(market.act("ben", { ...post, stockId: "pot", tillId: "box" }).ok).toBe(true);
  const buy = (stockId: string) =>
    market.act("lee", {
      kind: "stall-buy",
      stockId,
      receiveId: "leebasket",
      purseId: "leewallet",
      unitPrice: 2,
    });
  expect(buy("stock").ok).toBe(true);
  expect(buy("stock")).toMatchObject(exhausted);
  expect(buy("pot").ok).toBe(true);
  expect(buy("pot").ok).toBe(true);
  expect(buy("pot")).toMatchObject(exhausted);
  expect(market.balances("stock", "pot", "leebasket", "leewallet", "till", "box")).toEqual([
    9, 8, 3, 24, 2, 4,
  ]);
});

it("counts resident units in one conserved payment and keeps the remainder on replay", async () => {
  const world = await shop({ stock: 10 });
  const { pack } = world.template.pack;
  const policy = {
    ...pack.policy,
    shops: { ...pack.policy.shops!, listings: [{ ...listing, limit: day }] },
  };
  function pay(state: WorldState, quantity: number) {
    const id = "payment-" + state.revision;
    const live = LiveWorld.from(state);
    const input = containmentInput(
      advanceInput({ ...world, state: live.state }, id, state.simulationTime),
      "shop.pay",
      {
        schemaVersion: 1,
        purpose: "sale",
        actorId: "buyer",
        payeeId: "cooper",
        purseId: "wallet",
        tillId: "till",
        stockId: "stock",
        receiveId: "basket",
        unitPrice: 2,
        quantity,
      },
      id,
    );
    if (input.input.kind !== "command") throw new Error("command required");
    const attribution = { ...input.attribution, effectiveActorId: "buyer" };
    const { authorityDecisionId: _authority, ...intent } = attribution;
    return executeWorldKernel(
      {
        ...input,
        pack: { ...input.pack, pack: { ...pack, policy } },
        policies: { ...input.policies, policy },
        attribution,
        input: { ...input.input, command: { ...input.input.command, attribution: intent } },
      } as unknown as WorldKernelInput,
      { mode: "test", live },
    );
  }
  const { scriptedCognition: _beliefs, ...initial } = world.state;
  const first = pay(initial, 2);
  if (!first.ok) throw new Error(JSON.stringify(first.error));
  const { events } = first.result;
  expect(events).toMatchObject([
    { type: "shop.paid", payload: { goods: { quantity: 2 }, money: { quantity: 4 } } },
  ]);
  const replay = LiveWorld.from(initial);
  for (const event of events) replay.replay(event);
  const refused = { ok: false, error: { check: "shop.payment@1" } };
  for (const state of [
    first.result.state,
    replay.state,
    events.reduce(reduceWorldEvent, initial),
  ]) {
    expect(pay(state, 2)).toMatchObject(refused);
    const third = pay(state, 1);
    if (!third.ok) throw new Error(JSON.stringify(third.error));
    const after = third.result.state;
    expect(pay(after, 1)).toMatchObject(refused);
    expect(["stock", "basket", "wallet", "till"].map((id) => amount(after, id))).toEqual([
      7, 3, 24, 6,
    ]);
  }
});
