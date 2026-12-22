import type { ObjectId } from "@clockgrove/contracts";
import {
  createWorldState,
  decodeWorldScenario,
  deriveEnvironmentState,
  initialBoundaryExchanges,
  initialTrades,
  reduceWorldEvent,
  type WorldState,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import { executeWorldKernel } from "../src/world.js";
import { containmentInput } from "./containment.scenario.js";
import { baseSpec, ecologySample, quantityOf } from "./ecology.scenario.js";
import { advanceInput, type EnvironmentWorld } from "./environment.scenario.js";
import { scenarioInput, stateHash } from "./weather-needs.scenario.js";

async function exchangeWorld(): Promise<EnvironmentWorld> {
  const sample = ecologySample(
    baseSpec({
      actors: [
        ["ada", null],
        ["bo", null],
      ],
    }),
  );
  sample.pack.policy.trading = { schemaVersion: 1 };
  sample.pack.policy.boundaryExchanges = [
    {
      id: "market",
      name: "Valley market",
      kind: "food",
      supply: 0,
      absorb: 10,
      actorIds: ["ada"],
      payment: { kind: "water", perUnit: 2, purse: 6 },
    },
  ];
  const decoded = decodeWorldScenario(sample, await stateHash(sample));
  const holder = (objectId: string, kind: "food" | "water", quantity: number, owner: string) => ({
    objectId: objectId as ObjectId,
    archetypeId: "reference.bowl@1",
    spaceId: decoded.initialState.entities[0]!.spaceId,
    pose: decoded.initialState.entities[0]!.pose,
    resource: { kind, quantity },
    containment: { kind: "object" as const, capacity: 1, containerId: owner as ObjectId },
  });
  const initialState = createWorldState({
    ...decoded.initialState,
    environment: deriveEnvironmentState(decoded.pack.policy.environment!, 0n as never),
    boundaryExchanges: initialBoundaryExchanges(decoded.pack.policy.boundaryExchanges!),
    trades: initialTrades(),
    entities: [
      ...decoded.initialState.entities.map((entity) =>
        entity.needs === undefined
          ? entity
          : { ...entity, containment: { kind: "persona-inventory" as const, capacity: 2 } },
      ),
      holder("ada-basket", "food", 5, "ada"),
      holder("ada-jug", "water", 0, "ada"),
      holder("bo-basket", "food", 0, "bo"),
      holder("bo-jug", "water", 4, "bo"),
    ],
  });
  const template = await scenarioInput(undefined, 0, 32, {}, 32, {
    pack: decoded.pack,
    initialState,
  });
  return { template, state: template.partition.state, schedules: template.schedules };
}

function run(world: EnvironmentWorld, type: string, payload: object, actor: string, id: string) {
  const base = advanceInput(world, `${id}:base`, world.state.simulationTime);
  const attribution = { ...base.attribution, effectiveActorId: actor };
  const { authorityDecisionId: _authority, ...intent } = attribution;
  const input = containmentInput(
    { ...base, attribution },
    type,
    { schemaVersion: 1, ...payload },
    id,
  );
  if (input.input.kind !== "command") throw new Error("command required");
  return executeWorldKernel(
    {
      ...input,
      input: { ...input.input, command: { ...input.input.command, attribution: intent } },
    },
    { mode: "test" },
  );
}
function ok(result: ReturnType<typeof run>, world: EnvironmentWorld) {
  if (!result.ok)
    throw new Error(`${result.error.code} ${result.error.path} ${result.error.check}`);
  expect(result.result.events.reduce(reduceWorldEvent, world.state)).toEqual(result.result.state);
  return {
    world: { ...world, state: result.result.state, schedules: result.result.schedules },
    events: result.result.events,
  };
}
const total = (state: WorldState, kind: string) =>
  state.entities.reduce(
    (sum, entity) => sum + (entity.resource?.kind === kind ? entity.resource.quantity : 0),
    0,
  );
const offer = (tradeId: string) => ({
  tradeId,
  actorId: "ada",
  give: { objectId: "ada-basket", kind: "food", quantity: 2 },
  receiveObjectId: "ada-jug",
  toActorId: "bo",
  want: { objectId: "bo-jug", kind: "water", quantity: 3 },
});

it("settles a trade as two transfers, withdraws one, and refuses a distant acceptor", async () => {
  let world = await exchangeWorld();
  const offered = ok(run(world, "trade.offer", offer("t-1"), "ada", "o-1"), world);
  expect(offered.events.map((event) => event.type)).toEqual(["trade.offered"]);
  world = offered.world;
  expect(world.state.trades).toEqual([offer("t-1")]);
  expect(run(world, "trade.offer", offer("t-1"), "ada", "o-dup")).toMatchObject({
    ok: false,
    error: { path: "payload.tradeId", check: "trade.offer@1" },
  });

  const accept = { tradeId: "t-1", actorId: "bo", receiveObjectId: "bo-basket" };
  const settled = ok(run(world, "trade.accept", accept, "bo", "a-1"), world);
  expect(settled.events.map((event) => [event.type, event.payload])).toEqual([
    [
      "resource.transferred",
      { fromObjectId: "ada-basket", toObjectId: "bo-basket", kind: "food", quantity: 2 },
    ],
    [
      "resource.transferred",
      { fromObjectId: "bo-jug", toObjectId: "ada-jug", kind: "water", quantity: 3 },
    ],
    ["trade.settled", { ...accept, offererActorId: "ada" }],
  ]);
  for (const kind of ["food", "water"])
    expect(total(settled.world.state, kind)).toBe(total(world.state, kind));
  world = settled.world;
  expect(world.state.trades).toEqual([]);
  expect(
    ["ada-basket", "ada-jug", "bo-basket", "bo-jug"].map((id) => quantityOf(world.state, id)),
  ).toEqual([3, 3, 2, 1]);

  world = ok(
    run(
      world,
      "trade.offer",
      { ...offer("t-2"), want: { objectId: "bo-jug", kind: "water", quantity: 1 } },
      "ada",
      "o-2",
    ),
    world,
  ).world;
  expect(
    run(world, "trade.withdraw", { tradeId: "t-2", actorId: "bo" }, "bo", "w-0"),
  ).toMatchObject({
    ok: false,
    error: { path: "payload.actorId", check: "trade.actor@1" },
  });
  const away = {
    ...world,
    state: createWorldState({
      ...world.state,
      entities: world.state.entities.map((entity) =>
        entity.objectId === "bo" ? { ...entity, spaceId: "elsewhere" as never } : entity,
      ),
    }),
  };
  expect(run(away, "trade.accept", { ...accept, tradeId: "t-2" }, "bo", "a-2")).toMatchObject({
    ok: false,
    error: { path: "payload.actorId", check: "trade.reach@1" },
  });
  const withdrawn = ok(
    run(world, "trade.withdraw", { tradeId: "t-2", actorId: "ada" }, "ada", "w-1"),
    world,
  );
  expect(withdrawn.events.map((event) => [event.type, event.payload])).toEqual([
    ["trade.withdrawn", { tradeId: "t-2", actorId: "ada" }],
  ]);
  expect(withdrawn.world.state.trades).toEqual([]);
});

it("pays a market export from its finite purse and refuses an export the purse cannot pay", async () => {
  const world = await exchangeWorld();
  const sale = {
    boundaryId: "market",
    actorId: "ada",
    objectId: "ada-basket",
    kind: "food",
    direction: "export",
    quantity: 2,
  };
  expect(run(world, "boundary.exchange", sale, "ada", "s-0")).toMatchObject({
    ok: false,
    error: { path: "payload.paymentObjectId", check: "boundary.exchange@1" },
  });
  const paid = ok(
    run(world, "boundary.exchange", { ...sale, paymentObjectId: "ada-jug" }, "ada", "s-1"),
    world,
  );
  expect(paid.events.map((event) => event.type)).toEqual([
    "boundary.departed",
    "resource.boundary-exchanged",
    "resource.boundary-paid",
    "boundary.returned",
  ]);
  expect(paid.events[2]!.payload).toEqual({
    boundaryId: "market",
    boundaryName: "Valley market",
    actorId: "ada",
    objectId: "ada-jug",
    kind: "water",
    quantity: 4,
    purseRemaining: 2,
  });
  expect(quantityOf(paid.world.state, "ada-jug")).toBe(4);
  expect(total(paid.world.state, "water")).toBe(total(world.state, "water") + 4);
  expect(paid.world.state.boundaryExchanges).toEqual([
    { boundaryId: "market", supplyRemaining: 0, absorbRemaining: 8, purseRemaining: 2 },
  ]);
  const short = run(
    paid.world,
    "boundary.exchange",
    { ...sale, paymentObjectId: "ada-jug" },
    "ada",
    "s-2",
  );
  expect(short).toMatchObject({
    ok: false,
    error: { path: "payload.quantity", check: "boundary.exchange@1" },
  });
});
