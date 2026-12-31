// test-tier: 0
// test-seconds: 2
// test-claim: Posted stock authorizes exactly one unit at the owner's terms and sells out on replay.
import type {
  EventId,
  PrincipalId,
  WorldMembershipId,
  WorldPersonaId,
} from "@clockgrove/contracts";
import { reduceWorldEvent, type WorldState } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { LiveWorld } from "../src/index.js";
import { decideStall } from "../src/visitor/families/shops.js";
import { paymentRefusal } from "../src/world/payments.js";
import { executeWorldKernel, type WorldKernelInput } from "../src/world.js";
import { containmentInput } from "./containment.scenario.js";
import { advanceInput } from "./environment.scenario.js";
import { shop } from "./shop.scenario.js";

it("settles a resident's purchase on a player's authority alone", async () => {
  const world = await shop({ stock: 1 });
  const { pack } = world.template.pack;
  const owner = { kind: "persona", personaId: "ada" as WorldPersonaId } as const;
  const policy = {
    ...pack.policy,
    shops: { ...pack.policy.shops!, listings: [] },
    ownership: {
      schemaVersion: 1 as const,
      belongings: ["stock", "till"].map((objectId) => ({ objectId, owner })),
    },
  };
  const { scriptedCognition: _scripted, ...initial } = world.state;
  const state: WorldState = {
    ...initial,
    entities: world.state.entities.map((row) =>
      row.objectId === "till" ? { ...row, containment: { kind: "object", capacity: 1 } } : row,
    ),
  };
  const post = decideStall(
    policy,
    { entrySpaceId: state.entities[0]!.spaceId, spaces: [], entities: [], spaceDefinitions: [] },
    { state, possessions: [] },
    { personaId: owner.personaId, spaceId: state.entities[0]!.spaceId },
    { kind: "stall-post", stockId: "stock", tillId: "till", unitPrice: 3 },
  );
  if (!post.ok) throw new Error(JSON.stringify(post));
  const until = state.simulationTime + 1n;
  const timed: WorldState = {
    ...post.state,
    stalls: [{ ...post.state.stalls![0]!, until: String(until) }],
    visitors: [
      {
        personaId: owner.personaId,
        principalId: "ada" as PrincipalId,
        worldMembershipId: "ada" as WorldMembershipId,
        placedBy: "joined" as EventId,
        spaceId: null,
        turn: 1,
        discoveries: [],
        crossings: [],
        stallTerm: { until, posted: true },
      },
    ],
  };
  const live = LiveWorld.from(timed);
  const sale = {
    schemaVersion: 1,
    purpose: "sale",
    actorId: "buyer",
    payeeId: "ada",
    purseId: "wallet",
    tillId: "till",
    stockId: "stock",
    receiveId: "basket",
    quantity: 1,
    unitPrice: 3,
  };
  expect(paymentRefusal(policy, timed, sale, "buyer")).toBeUndefined();
  expect(
    paymentRefusal(
      policy,
      { ...timed, simulationTime: until as WorldState["simulationTime"] },
      sale,
      "buyer",
    ),
  ).toBe("payload.stockId");
  const pay = (terms: object) => {
    const input = containmentInput(
      advanceInput({ ...world, state: live.state }, "buy", 0n),
      "shop.pay",
      { ...sale, ...terms },
      "buy",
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
  };
  for (const terms of [
    { quantity: 2 },
    { unitPrice: 2 },
    { tillId: "wallet" },
    { payeeId: "cooper" },
  ])
    expect(pay(terms)).toMatchObject({ ok: false, error: { check: "shop.payment@1" } });
  const result = pay({});
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  expect(result.result.events).toMatchObject([
    {
      type: "shop.paid",
      payload: {
        actorId: "buyer",
        stallOwnerId: "ada",
        goods: { quantity: 1 },
        money: { quantity: 3 },
      },
    },
  ]);
  const replay = LiveWorld.from(timed);
  for (const event of result.result.events) replay.replay(event);
  for (const after of [
    live.state,
    replay.state,
    result.result.events.reduce(reduceWorldEvent, timed),
  ]) {
    expect(after.stalls).toBeUndefined();
    expect(after.visitors?.[0]?.stallTerm).toEqual({ until, posted: false });
    expect(after.saleStories?.map((row) => row.actorId)).not.toContain("ada");
    expect(
      ["stock", "basket", "wallet", "till"].map(
        (id) => after.entities.find((row) => row.objectId === id)?.resource?.quantity,
      ),
    ).toEqual([0, 1, 27, 3]);
  }
});
