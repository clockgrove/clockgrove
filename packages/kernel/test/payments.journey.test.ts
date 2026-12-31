// test-tier: 0
// test-seconds: 2
// test-claim: Sales exclude reserved stock and exchange the surplus for money in one replayable event, wages and rent use the same accounts.
import type { ObjectId, SimTimeMs } from "@clockgrove/contracts";
import {
  answerDelivery,
  offerDelivery,
  reduceWorldEvent,
  type WorldState,
  withDeliveries,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import { LiveWorld, shopPrice } from "../src/index.js";
import { decideStall, shopStockTag } from "../src/visitor/families/shops.js";
import { executeWorldKernel, type WorldKernelInput } from "../src/world.js";
import { containmentInput } from "./containment.scenario.js";
import { advanceInput, type EnvironmentWorld } from "./environment.scenario.js";
import { shop } from "./shop.scenario.js";

const sale = { purpose: "sale", quantity: 2, unitPrice: 9, stockId: "stock", receiveId: "basket" };
function pay(
  world: EnvironmentWorld,
  terms: object,
  actor = "buyer",
  live?: LiveWorld,
  people?: WorldKernelInput["people"],
) {
  const id = "payment-" + world.state.revision;
  const input = containmentInput(
    advanceInput(world, id, world.state.simulationTime),
    "shop.pay",
    {
      schemaVersion: 1,
      actorId: "buyer",
      payeeId: "cooper",
      purseId: "wallet",
      tillId: "till",
      ...terms,
    },
    id,
  );
  if (input.input.kind !== "command") throw new Error("command required");
  const attribution = { ...input.attribution, effectiveActorId: actor };
  const { authorityDecisionId: _authority, ...intent } = attribution;
  return executeWorldKernel(
    {
      ...input,
      ...(people && { people }),
      attribution,
      input: { ...input.input, command: { ...input.input.command, attribution: intent } },
    } as unknown as WorldKernelInput,
    { mode: "test", ...(live && { live }) },
  );
}
function balances(state: WorldState) {
  return ["stock", "basket", "wallet", "till"].map(
    (id) => state.entities.find((row) => row.objectId === id)?.resource?.quantity,
  );
}
it("settles sales, wages and rent once and replays both sides", async () => {
  let world: EnvironmentWorld = await shop();
  for (const [terms, expected] of [
    [sale, [1, 2, 12, 18]],
    [{ purpose: "wages", quantity: 5 }, [1, 2, 7, 23]],
    [{ purpose: "rent", quantity: 7 }, [1, 2, 0, 30]],
  ] as const) {
    const live = LiveWorld.from(world.state);
    const replayed = LiveWorld.from(world.state);
    const outcome = pay({ ...world, state: live.state }, terms, "buyer", live);
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
    const { events, state, schedules } = outcome.result;
    expect(events).toMatchObject([
      {
        type: "shop.paid",
        payload: { actorId: "buyer", payeeId: "cooper", purpose: terms.purpose },
      },
    ]);
    expect(events.reduce(reduceWorldEvent, world.state)).toEqual(state);
    for (const event of events) replayed.replay(event);
    expect(balances(replayed.state)).toEqual(expected);
    expect(balances(live.state)).toEqual(expected);
    expect(balances(state)).toEqual(expected);
    world = { ...world, state, schedules };
  }
});
it("refuses stale prices, wrong custody, short balances and impersonation before settlement", async () => {
  const world = await shop();
  for (const result of [
    pay(world, sale, "cooper"),
    pay(world, { ...sale, purseId: "till", tillId: "wallet" }),
    pay(world, { ...sale, unitPrice: 6 }),
    pay(await shop({ stock: 1 }), sale),
    pay(await shop({ coins: 17 }), sale),
  ]) {
    expect(result).toMatchObject({ ok: false, error: { check: "shop.payment@1" } });
  }
  expect(balances(world.state)).toEqual([3, 0, 30, 0]);
});

it("checks resident loads before committing a sale or payment", async () => {
  const world = await shop();
  const policy = world.template.pack.pack.policy;
  const map = {
    carrying: true,
    amounts: policy.amounts,
    spaces: [],
    entities: [],
    spaceDefinitions: [],
    facts: [{ subject: "till", fact: "mass", value: 24960 }],
  } as unknown as NonNullable<WorldKernelInput["people"]>["policy"];
  const people = { policy: map, possessions: [] };
  for (const terms of [sale, { purpose: "rent", quantity: 9 }]) {
    const live = LiveWorld.from(world.state);
    expect(pay({ ...world, state: live.state }, terms, "buyer", live, people)).toMatchObject({
      ok: false,
      error: { check: "shop.payment@1", path: "payload.tillId" },
    });
  }
  expect(pay(world, { purpose: "rent", quantity: 8 }, "buyer", undefined, people).ok).toBe(true);
  expect(balances(world.state)).toEqual([3, 0, 30, 0]);
});
it("checks resident loads when a player buys from a held till", async () => {
  const world = await shop();
  const base = world.template.pack.pack.policy;
  const policy = {
    ...base,
    shops: {
      ...base.shops!,
      listings: base.shops!.listings.map((row) => ({ ...row, tillId: "till" })),
    },
  };
  const personaId = "guest" as import("@clockgrove/contracts").WorldPersonaId;
  const cooper = world.state.entities.find((e) => e.objectId === "cooper")!;
  const state = {
    ...world.state,
    entities: world.state.entities.map((e) => {
      if (!["wallet", "basket", "till"].includes(e.objectId)) return e;
      const { containerId, ...containment } = e.containment!;
      return {
        ...e,
        containment,
        heldBy:
          e.objectId === "till"
            ? { kind: "character" as const, objectId: cooper.objectId }
            : { kind: "persona" as const, personaId },
      };
    }),
  };
  const possessions = state.entities.flatMap(({ objectId, heldBy }) =>
    heldBy ? [{ objectId, holder: heldBy }] : [],
  );
  const buy = (mass: number) =>
    decideStall(
      policy,
      {
        carrying: true,
        amounts: policy.amounts,
        spaces: [],
        entities: [],
        spaceDefinitions: [],
        facts: [{ subject: "till", fact: "mass", value: mass }],
      } as unknown as Parameters<typeof decideStall>[1],
      { state, possessions },
      { personaId, spaceId: cooper.spaceId },
      {
        kind: "shop-buy",
        stockId: "stock",
        goodsId: "basket",
        purseId: "wallet",
        stockTag: shopStockTag("salt", "stock", 3),
        unitPrice: 9,
      },
      "salt",
    );
  expect(buy(24955).ok).toBe(true);
  expect(buy(24956)).toEqual({
    ok: false,
    code: "stall-unavailable",
    reason: "They cannot carry that much.",
  });
});

it("posts and sells only the surplus after a resident promises stock", async () => {
  const world = await shop();
  const at = world.state.simulationTime;
  const debtor = { kind: "character", objectId: "cooper" as ObjectId } as const;
  const creditor = { kind: "character", objectId: "buyer" as ObjectId } as const;
  const pending = offerDelivery(
    [],
    {
      deliveryId: "barrels",
      debtor,
      creditor,
      give: { kind: "barrel", quantity: 2 },
      deadline: (at + 1000000n) as SimTimeMs,
    },
    debtor,
    at,
  )!;
  const state = withDeliveries(
    world.state,
    answerDelivery(pending, "barrels", creditor, "accept", at)!,
  );
  expect(shopPrice(world.template.pack.pack.policy, state, "stock")?.available).toBe(1);
  expect(pay({ ...world, state }, sale).ok).toBe(false);
  const sold = pay({ ...world, state }, { ...sale, quantity: 1 });
  if (!sold.ok) throw Error(sold.error.check);
  expect(balances(sold.result.state)).toEqual([2, 1, 21, 9]);
  expect(shopPrice(world.template.pack.pack.policy, sold.result.state, "stock")?.available).toBe(0);
});
