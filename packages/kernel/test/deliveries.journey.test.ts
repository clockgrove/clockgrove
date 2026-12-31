// test-tier: 0
// test-seconds: 1
// test-claim: Delivery consent, partial credit and release survive stepped or sleeping world time with a single journal outcome. Only parties and original witnesses learn outcomes and weigh them by deed policy.

import type { ObjectId, SimTimeMs, WorldPersonaId } from "@clockgrove/contracts";
import { decodeDeedPolicy } from "@clockgrove/contracts";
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
import {
  DEFAULT_BELIEF_POLICY,
  DEFAULT_RELATIONSHIP_POLICY,
  hearDeed,
  perceiveWorldCognition,
  regardFor,
  reviseWorldBeliefs,
  tellOfDeed,
  withNotices,
} from "../src/index.js";
import { decideDelivery } from "../src/visitor/families/deliveries.js";
import { environmentWorld, GOLDEN_SPEC, runChain } from "./environment.scenario.js";
import { mover, spatialFixture } from "./spatial.scenario.js";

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

it("delivery news follows the original audience and changes only their regard", async () => {
  const people = ["pilot", "mechanic", "smith", "outsider", "distant"];
  const { partition, pack, attribution } = await spatialFixture([
    ...people.map((id) => mover(id, [0n, 0n], { conversationMode: "cognitive" })),
    mover("gear", [0n, 0n]),
  ]);
  const state = partition.state;
  const at = state.simulationTime;
  const deeds = decodeDeedPolicy({
    type: "clockgrove.deed-policy",
    schemaVersion: 1,
    confidence: { heard: 10000, seen: 10000 },
    regard: {
      kept: { trust: 700, fadesOverMs: null },
      defaulted: { trust: -800, fadesOverMs: null },
    },
  });
  const perception = {
    actors: people,
    policyVersion: "ears@1",
    modality: "sound",
    modalities: {},
    deeds,
    policy: {
      version: 3,
      modalities: [{ modality: "sound", range: 1000 }],
      access: [{ observerId: "distant", effect: "reduce" }],
      attention: [],
      occlusions: [],
      subscribers: [],
      viewers: [],
    },
  };
  const debtor = crew("pilot"),
    creditor = crew("mechanic");
  const deliveries = offerDelivery(
    [],
    {
      deliveryId: "gear",
      give: { objectId: "gear" },
      debtor,
      creditor,
      deadline: time(Number(at) + 100),
    },
    debtor,
    at,
  )!;
  const before = createWorldState({
    ...state,
    deliveries,
    entities: state.entities.map((e) =>
      e.objectId === "outsider" ? { ...e, spaceId: "elsewhere" as typeof e.spaceId } : e,
    ),
  });
  const yes = decideDelivery(
    { state: before, policy: pack.pack.policy, by: creditor, spaceId: "zone", perception },
    { kind: "delivery-accept", deliveryId: "gear" },
    "yes",
  );
  if (!yes.ok) throw Error(yes.reason);
  const scope = { worldId: state.worldId, timelineId: state.timelineId };
  const record = (id: string) => ({ eventId: id, commandId: id, type: "visitor.commons" });
  const news = withNotices(before, yes.state, record("yes"), perception, {}, []);
  expect(news.flatMap((n) => n.deeds?.map((d) => [n.draft.actorId, d.kind]) ?? []).sort()).toEqual([
    ["mechanic", "promised"],
    ["pilot", "promised"],
    ["smith", "promised"],
  ]);
  const away = createWorldState({
    ...yes.state,
    entities: state.entities.map((e) =>
      e.objectId === "smith" ? { ...e, spaceId: "elsewhere" as typeof e.spaceId } : e,
    ),
  });
  const delivered = creditDelivery(
    away.deliveries!,
    { from: debtor, to: creditor, wholeObjectId: "gear" },
    at,
  );
  const kept = withNotices(
    away,
    { ...away, deliveries: delivered.deliveries },
    record("give"),
    perception,
    {},
    [],
  );
  const broken = perceiveWorldCognition(
    away,
    ["warning", "broken"].map((outcome, i) => ({
      ...record(outcome),
      kernelEvent: {
        ...scope,
        tenantId: state.tenantId,
        partitionId: state.partitionId,
        attribution,
        policyVersions: {},
        schemaVersion: 1,
        type: "delivery.due",
        simulationTime: time(Number(at) + (i ? 100 : 75)),
        payload: { deliveryId: "gear", outcome },
      },
    })) as Parameters<typeof perceiveWorldCognition>[1],
    perception,
  ).perceptions;
  for (const [events, kind, trust] of [
    [kept, "kept", 5700],
    [broken, "defaulted", 4200],
  ] as const) {
    const { revisions } = reviseWorldBeliefs(events, {
      scope,
      history: [],
      policy: DEFAULT_BELIEF_POLICY,
    });
    const beliefs = revisions.map((r) => r.payload);
    expect(beliefs.map((b) => b.proposition.object).sort()).toEqual(["mechanic", "pilot", "smith"]);
    const witness = beliefs.find((b) => b.proposition.object === "smith")!;
    const report = tellOfDeed(witness, "outsider");
    expect(report).toMatchObject({
      relation: kind,
      deed: { doer: { personId: "pilot" }, ownerId: "mechanic", thingId: "gear" },
    });
    expect(
      hearDeed(
        { speakerId: "smith", deedId: report.subjectId, kind, claim: report.deed! },
        Number(at) + 100,
        5000,
        8000,
        witness,
      ),
    ).toMatchObject({
      kind,
      confidence: 4000,
      deed: { source: "told", tellerId: "smith", doer: { personId: "pilot", confidence: 4000 } },
    });
    const score = (holderId: string) =>
      regardFor({
        holderId,
        personId: "pilot",
        at: Number(at) + 100,
        deeds,
        beliefs,
        relationships: [],
        policy: DEFAULT_RELATIONSHIP_POLICY,
      }).trust;
    expect([score("mechanic"), score("smith"), score("outsider")]).toEqual([trust, trust, 5000]);
  }
});
