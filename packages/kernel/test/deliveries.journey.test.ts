// test-tier: 0
// test-seconds: 1
// test-claim: Delivery consent, partial credit and release survive stepped or sleeping world time with a single journal outcome.

import type { ObjectId, SimTimeMs, WorldPersonaId } from "@clockgrove/contracts";
import {
  answerDelivery,
  createWorldState,
  creditDelivery,
  type Delivery,
  type DeliveryTerms,
  type Holder,
  offerDelivery,
  reduceWorldEvent,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import { environmentWorld, GOLDEN_SPEC, runChain } from "./environment.scenario.js";

const player = (id: string): Holder => ({ kind: "persona", personaId: id as WorldPersonaId });
const crew = (id: string): Holder => ({ kind: "character", objectId: id as ObjectId });
const debtor = player("traveller"),
  creditor = crew("trader");
const time = (n: number) => BigInt(n) as SimTimeMs;
const terms: DeliveryTerms = {
  deliveryId: "water",
  debtor,
  creditor,
  give: { kind: "water", quantity: 3 },
  storeId: "tank",
  deadline: time(100),
};
function agree(proposal: DeliveryTerms, list: readonly Delivery[] = []) {
  const offered = offerDelivery(list, proposal, proposal.creditor, time(0))!;
  return answerDelivery(offered, proposal.deliveryId, proposal.debtor, "accept", time(4))!;
}

it("limits unanswered offers per proposer across roles and frees capacity on acceptance", () => {
  let list: readonly Delivery[] = [];
  for (let i = 0; i < 8; i++) {
    list = offerDelivery(list, { ...terms, deliveryId: `water-${i}` }, debtor, time(0))!;
  }
  expect(list).toHaveLength(8);
  const reversed = { ...terms, debtor: creditor, creditor: debtor };
  expect(offerDelivery(list, reversed, debtor, time(1))).toBeUndefined();
  expect(offerDelivery(list, terms, creditor, time(1))).toHaveLength(9);
  const accepted = answerDelivery(list, "water-0", creditor, "accept", time(1))!;
  expect(offerDelivery(accepted, reversed, debtor, time(2))).toHaveLength(9);
});

it("binds only on the second yes and releases only on the creditor's word before the deadline", () => {
  const offered = offerDelivery([], terms, debtor, time(0))!;
  expect(
    creditDelivery(
      offered,
      { from: debtor, to: creditor, amount: { kind: "water", quantity: 3 } },
      time(1),
    ).kept,
  ).toEqual([]);
  for (const by of [debtor, player("trader")])
    expect(answerDelivery(offered, "water", by, "accept", time(1))).toBeUndefined();
  const open = answerDelivery(offered, "water", creditor, "accept", time(2))!;
  expect(open[0]?.acceptedAt).toBe(2n);
  expect(answerDelivery(open, "water", debtor, "release", time(3))).toBeUndefined();
  expect(answerDelivery(open, "water", creditor, "release", time(100))).toBeUndefined();
  expect(answerDelivery(open, "water", creditor, "release", time(3))).toEqual([]);
});

it("credits a store and a gift only once, soonest first, preserving the rest", () => {
  const list = agree({ ...terms, deliveryId: "another", deadline: time(120) }, agree(terms));
  const amount = { kind: "water", quantity: 4 };
  for (const to of [player("trader"), { storeId: "other" }])
    expect(creditDelivery(list, { from: debtor, to, amount }, time(5)).deliveries).toEqual(list);
  const first = creditDelivery(list, { from: debtor, to: { storeId: "tank" }, amount }, time(5));
  expect(first.kept.map((d) => d.deliveryId)).toEqual(["water"]);
  expect(first.deliveries).toMatchObject([{ deliveryId: "another", remaining: 2 }]);
  expect(
    creditDelivery(
      first.deliveries,
      { from: debtor, to: creditor, amount: { kind: "water", quantity: 2 } },
      time(6),
    ).deliveries,
  ).toEqual([]);
  const book = agree({ ...terms, creditor: player("reader"), give: { objectId: "folio" } });
  expect(
    creditDelivery(book, { from: debtor, to: player("reader"), wholeObjectId: "copy" }, time(6))
      .kept,
  ).toEqual([]);
  expect(
    creditDelivery(book, { from: debtor, to: player("reader"), wholeObjectId: "folio" }, time(6))
      .kept,
  ).toEqual(book);
});

it("warns, lapses unanswered terms and breaks exactly once even across a sleeping world's continuations", async () => {
  const base = runChain(
    await environmentWorld({ ...GOLDEN_SPEC, actors: GOLDEN_SPEC.actors.slice(0, 1) }),
    "begin",
    4n,
  ).world;
  const spare = {
    ...terms,
    debtor: crew("pilot"),
    creditor: crew("mechanic"),
    deliveryId: "spare",
    give: { objectId: "gear" },
  };
  const partial = creditDelivery(
    agree(terms),
    { from: debtor, to: creditor, amount: { kind: "water", quantity: 1 } },
    time(4),
  );
  const deliveries = offerDelivery(
    agree(spare, partial.deliveries),
    { ...terms, deliveryId: "unsigned" },
    creditor,
    time(4),
  )!;
  const world = { ...base, state: createWorldState({ ...base.state, deliveries }) };
  const due = (run: ReturnType<typeof runChain>) =>
    run.events.flatMap((e) =>
      e.type === "delivery.due"
        ? [[e.simulationTime, e.payload.deliveryId, e.payload.outcome]]
        : [],
    );
  const slept = runChain(world, "sleep", 200n);
  const early = runChain(world, "early", 99n);
  const late = runChain(early.world, "late", 200n, 1024, 2);
  expect(due(slept)).toEqual([
    [76n, "spare", "warning"],
    [76n, "water", "warning"],
    [100n, "spare", "broken"],
    [100n, "unsigned", "lapsed"],
    [100n, "water", "broken"],
  ]);
  expect(early.world.state.deliveries?.find((d) => d.deliveryId === "water")?.remaining).toBe(2);
  const first = slept.events.find((e) => e.type === "delivery.due")!;
  expect(() =>
    reduceWorldEvent(world.state, { ...first, payload: { ...first.payload, outcome: "broken" } }),
  ).toThrow();
  expect(late.incomplete).toBeGreaterThan(0);
  expect([...due(early), ...due(late)]).toEqual(due(slept));
  expect(slept.world.state.deliveries).toBeUndefined();
  expect(late.world.state.deliveries).toBeUndefined();
  expect(slept.events.reduce(reduceWorldEvent, world.state)).toEqual(slept.world.state);
});
