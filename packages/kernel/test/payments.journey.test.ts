// test-tier: 0
// test-seconds: 2
// test-claim: Sales exchange stock for money in one replayable event, wages and rent use the same accounts.
import { reduceWorldEvent, type WorldState } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { LiveWorld } from "../src/index.js";
import { executeWorldKernel, type WorldKernelInput } from "../src/world.js";
import { containmentInput } from "./containment.scenario.js";
import { advanceInput, type EnvironmentWorld } from "./environment.scenario.js";
import { shop } from "./shop.scenario.js";

const sale = { purpose: "sale", quantity: 2, unitPrice: 9, stockId: "stock", receiveId: "basket" };
function pay(world: EnvironmentWorld, terms: object, actor = "buyer", live?: LiveWorld) {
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
