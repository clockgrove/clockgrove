import { join } from "node:path";
import {
  describePlotRefusal,
  plotDisagreement,
  plotOwnerDisagreement,
  type WorldBehaviorPolicy,
  type WorldState,
} from "@clockgrove/domain";
import { sha256Hex } from "@clockgrove/kernel";
import { buildWorldPack, decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import {
  createSimulatorPackPorts,
  plotAwayReport,
  previewSeedProjection,
  runScenario,
} from "../src/index.js";
import { loadPack, REPO_ROOT } from "./conformance/pack-source.js";

type Rec = Record<string, unknown>;
const ports = { sha256: async (bytes: Uint8Array) => sha256Hex(bytes) };
const pack = await loadPack(join(REPO_ROOT, "worlds/wickerfold"));
const POLICY = "policies/behavior.json";
const policy = (decodeResource(pack.source.resources[POLICY]!, POLICY) as { policy: Rec })
  .policy as unknown as WorldBehaviorPolicy;
const scenarioNamed = (name: string) =>
  pack.scenarios.find((file) => file.name === name)!.document as Rec;
const day = scenarioNamed("wickerfold-day");

async function build(source: typeof pack.source) {
  const built = await buildWorldPack(source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(built.error.code);
  return built.value.artifact;
}
const artifact = await build(pack.source);

async function execute(steps: unknown[], extra: Rec = {}, source = pack.source, art = artifact) {
  const scenario = { ...day, assertions: [], name: "wickerfold-journey", steps, ...extra };
  const result = await runScenario({ artifact: art, source, scenario }, ports);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value.bundle.runs[0]!;
}
const tend = (key: string, type: string, actor: string, payload: Rec) => ({
  key,
  kind: "command",
  type,
  version: 1,
  payload: type === "resource.transfer" ? payload : { actorId: `wick.${actor}`, ...payload },
  via: { actor: `wick.${actor}`, capability: "wick.tend@1" },
});
const take = (key: string, actor: string, from: string, to: string) =>
  tend(key, "resource.transfer", actor, {
    fromObjectId: `wick.${from}`,
    toObjectId: `wick.${to}`,
    kind: "food",
    quantity: 1,
  });
const until = (key: string, to: bigint) => ({ key, kind: "advance", mode: "fast-forward", to });
const PLOT = { plotId: "wick.plot-bettany" };
const UNBOUND = "CAPABILITY_COMMAND_UNDECLARED";
const water = (key: string, actor: string) =>
  tend(key, "plot.water", actor, { ...PLOT, fromObjectId: `wick.can-${actor}`, quantity: 10 });
const harvest = (key: string, actor: string) =>
  tend(key, "plot.harvest", actor, { ...PLOT, toObjectId: `wick.basket-${actor}`, quantity: 1 });
const grant = (key: string, grantee: string, uses: string[]) =>
  tend(key, "plot.grant", "bettany", { ...PLOT, granteeActorId: `wick.${grantee}`, uses });
const events = (run: { events: unknown }) => run.events as unknown as Rec[];
const held = (run: Awaited<ReturnType<typeof execute>>, ids: string[]) =>
  ids.map(
    (id) => run.finalState.entities.find((e) => e.objectId === `wick.${id}`)!.resource!.quantity,
  );
const outcomes = (run: { commands: readonly Rec[] }) =>
  run.commands
    .filter((command) => command.role === "command")
    .map((command) => {
      const outcome = command.outcome as Rec;
      return `${command.step} ${outcome.status === "accepted" ? "accepted" : (outcome.check ?? outcome.code)}`;
    });

let dayRun: ReturnType<typeof execute> | undefined;
// The committed day with refusals spliced in before the trade is accepted.
const tradingDay = () => {
  const steps = day.steps as Rec[];
  const at = steps.findIndex((step) => step.key === "accept");
  const offer = steps[at - 1]!;
  return (dayRun ??= execute([
    ...steps.slice(0, at),
    { ...offer, key: "offer-again" },
    tend("dellis-accepts", "trade.accept", "dellis", {
      tradeId: "wick.trade-corwin-bettany",
      receiveObjectId: "wick.basket-dellis",
    }),
    ...steps.slice(at),
  ]));
};

it("builds 24 owned plots and 4 open plots on the green of seeded crops beside a well, rain barrels and weather", async () => {
  const plots = policy.plots!.entries;
  const owned = plots.filter((plot) => plot.ownerActorId !== undefined);
  expect(owned.length).toBe(24);
  expect(new Set(owned.map((plot) => plot.ownerActorId)).size).toBe(24);
  expect(plots.filter((plot) => plot.ownerActorId === undefined)).toMatchObject(
    [1, 2, 3, 4].map((n) => ({
      id: `wick.plot-green-${n}`,
      plantId: `wick.crop-green-${n}`,
      waterObjectId: `wick.can-green-${n}`,
      foodObjectId: `wick.basket-green-${n}`,
    })),
  );
  const plants = policy.ecology!.plants;
  expect(plants.length).toBe(28);
  expect(plants.every((plant) => plant.stages[0]!.name === "seed")).toBe(true);
  expect(policy.environment!.weatherSegments.map((segment) => segment.rainIntensity)).toEqual([
    0, 10000,
  ]);
  const run = await execute([until("tick", 200_000n)]);
  const state = run.finalState;
  expect(state.ecology!.plants.filter((plant) => plant.stage === 0).length).toBe(28);
  const water = state.entities.filter((entity) => entity.resource?.kind === "water");
  expect(water.filter((entity) => !entity.objectId.startsWith("wick.can-"))).toMatchObject([
    { objectId: "wick.barrel-lane", resource: { quantity: 0 } },
    { objectId: "wick.barrel-row", resource: { quantity: 0 } },
    { objectId: "wick.well", resource: { quantity: 1200 } },
  ]);
  expect(state.environment).toMatchObject({ phase: "night", segmentIndex: 0 });
});

it("keeps a plot whose dead owner lifecycle compaction dropped from the state", () => {
  // Neither an entity nor a lineage entry: a full lineage evicted the dead owner after genesis.
  const plots = policy.plots!.entries.map((plot) => ({ plotId: plot.id, grants: [] }));
  const compacted = { entities: [], plots } as unknown as WorldState;
  expect(plotDisagreement(policy, compacted)).toBeUndefined();
  expect(plotOwnerDisagreement(policy, compacted)).toBe("policy.plots.entries[0].ownerActorId");
});

it("grows a watered crop to ripe and spoiled while dry crops wait, every unit with a cause", async () => {
  const steps = [
    water("owner-waters", "bettany"),
    until("day-1", 86_500_000n),
    until("day-3", 259_100_000n),
    until("day-8", 691_300_000n),
  ];
  // The crop spoils on day 6, the last thing the full record shows; the summary covers all eight.
  const run = await execute([...steps.slice(0, 3), until("day-6", 460_000_000n)]);
  const stages = events(run)
    .filter((event) => event.type === "growth.stage-changed")
    .map(({ simulationTime, payload }) => `${simulationTime} ${JSON.stringify(payload)}`);
  // Only the watered crop grows before the rain; every other plot stays a seed.
  expect(stages.filter((line) => BigInt(line.split(" ")[0]!) < 259_200_000n)).toEqual([
    '28800000 {"objectId":"wick.crop-bettany","stageIndex":1,"stageName":"sprout"}',
    '43200000 {"objectId":"wick.crop-bettany","stageIndex":2,"stageName":"ripe","yield":{"quantity":3}}',
  ]);
  expect(stages.filter((line) => line.includes('"spoiled"'))).toEqual([
    '459671428 {"objectId":"wick.crop-bettany","stageIndex":3,"stageName":"spoiled","spoiled":{"quantity":3}}',
  ]);
  expect(held(run, ["crop-bettany"])).toEqual([0]);
  const summary = (await execute(steps, { recording: "summarised" })).summary as Rec;
  expect(summary.conservation).toEqual({
    check: "resource.quantity-conservation@1",
    violation: null,
  });
  expect(summary.resources).toEqual([
    { kind: "food", initial: 0n, causes: [{ type: "growth.stage-changed", quantity: 27n }] },
    {
      kind: "water",
      initial: 1480n,
      causes: [
        { type: "plot.watered", quantity: -10n },
        { type: "resource.weather-integrated", quantity: 60n },
      ],
    },
  ]);
});

it("gates a neighbour's watering, harvest and taking until the owner grants each use", async () => {
  const run = await execute([
    water("corwin-waters-early", "corwin"),
    tend("corwin-grants", "plot.grant", "corwin", {
      ...PLOT,
      granteeActorId: "wick.dellis",
      uses: ["water"],
    }),
    water("owner-waters", "bettany"),
    until("ripe", 50_500_000n),
    harvest("corwin-harvests-early", "corwin"),
    take("corwin-takes", "corwin", "crop-bettany", "basket-corwin"),
    take("dellis-takes-basket", "dellis", "basket-bettany", "basket-dellis"),
    grant("grant-dellis", "dellis", ["harvest"]),
    water("dellis-waters", "dellis"),
    harvest("dellis-harvests", "dellis"),
    grant("grant-corwin", "corwin", ["harvest", "water"]),
    water("corwin-waters", "corwin"),
    harvest("corwin-harvests", "corwin"),
    harvest("owner-harvests", "bettany"),
  ]);
  expect(outcomes(run)).toEqual([
    "corwin-waters-early plot.permission@1",
    "corwin-grants plot.owner@1",
    "owner-waters accepted",
    "corwin-harvests-early plot.permission@1",
    `corwin-takes ${UNBOUND}`,
    `dellis-takes-basket ${UNBOUND}`,
    "grant-dellis accepted",
    "dellis-waters plot.permission@1",
    "dellis-harvests accepted",
    "grant-corwin accepted",
    "corwin-waters accepted",
    "corwin-harvests accepted",
    "owner-harvests accepted",
  ]);
  const describe = (step: string, context: Rec = PLOT) =>
    describePlotRefusal(
      policy,
      context,
      run.commands.find((c) => c.step === step)!.outcome as never,
    );
  const plot = "Plot Bettany's quickcress plot on Lantern Lane belongs to wick.bettany";
  expect([describe("dellis-waters"), describe("corwin-grants")]).toEqual([
    `${plot}, who has not allowed you to water it.`,
    `${plot}; only they may grant its use.`,
  ]);
  // A pack that does bind a bare transfer still cannot take from a plot without a harvest grant.
  const source = structuredClone(pack.source);
  const manifest = source.manifest as { capabilities: { commands: Rec[] }[] };
  manifest.capabilities[0]!.commands.push({ type: "resource.transfer", version: 1 });
  const bound = await execute(
    [
      water("owner-waters", "bettany"),
      until("ripe", 50_500_000n),
      take("corwin-takes", "corwin", "crop-bettany", "basket-corwin"),
    ],
    {},
    source,
    await build(source),
  );
  expect(outcomes(bound)).toEqual(["owner-waters accepted", "corwin-takes plot.permission@1"]);
  const takes = bound.commands.find((c) => c.step === "corwin-takes")!.outcome as never;
  expect(describePlotRefusal(policy, { fromObjectId: "wick.crop-bettany" }, takes)).toBe(
    `${plot}, who has not allowed you to harvest it.`,
  );
  const holders = [
    "crop-bettany",
    "basket-bettany",
    "basket-corwin",
    "basket-dellis",
    "can-corwin",
  ];
  expect(held(run, holders)).toEqual([0, 1, 1, 1, 0]);
});

it("settles a trade and pays a sale from the Exchange's finite purse, never from nothing", async () => {
  const run = await tradingDay();
  expect(outcomes(run).slice(5, 9)).toEqual([
    "offer accepted",
    "offer-again trade.offer@1",
    "dellis-accepts trade.actor@1",
    "accept accepted",
  ]);
  expect(events(run).filter((event) => event.type === "trade.settled")).toHaveLength(1);
  const holders = ["basket-corwin", "can-corwin", "basket-bettany", "can-bettany"];
  expect(held(run, holders)).toEqual([0, 4, 0, 15]);
  const sell = run.commands.find((command) => command.step === "sell")!;
  const sale = events(run).filter((event) => event.commandId === sell.commandId);
  expect(sale.map((event) => event.type)).toEqual([
    "boundary.departed",
    "resource.boundary-exchanged",
    "resource.boundary-paid",
    "boundary.returned",
  ]);
  expect(sale[2]!.payload).toMatchObject({
    objectId: "wick.can-bettany",
    quantity: 9,
    purseRemaining: 591,
  });

  // The same day against an Exchange whose purse holds only 8 water.
  const source = structuredClone(pack.source);
  const text = new TextDecoder().decode(source.resources[POLICY]);
  source.resources[POLICY] = new TextEncoder().encode(text.replace('"purse":600', '"purse":8'));
  const manifest = source.manifest as { policies: Rec[]; expectedSeedProjectionHash: string };
  const entry = manifest.policies.find((policy) => policy.path === POLICY)!;
  entry.sha256 = await sha256Hex(source.resources[POLICY]!);
  const preview = await previewSeedProjection(source, ports);
  if (!preview.ok) throw new Error(JSON.stringify(preview.error));
  manifest.expectedSeedProjectionHash = preview.value.actual;
  const steps = day.steps as Rec[];
  const sale3 = steps.find((step) => step.key === "sell")!;
  const { paymentObjectId: _paid, ...unpaid } = sale3.payload as Rec;
  const selling = (key: string, quantity: number, payload = sale3.payload as Rec) => ({
    ...sale3,
    key,
    payload: { ...payload, quantity },
  });
  const sales = ["sell-unpaid", "sell-3", "sell-2", "sell-1"].map((key, index) =>
    selling(key, [2, 3, 2, 1][index]!, index === 0 ? unpaid : undefined),
  );
  const short = await execute(
    [...steps.slice(0, steps.indexOf(sale3)), ...sales],
    {},
    source,
    await build(source),
  );
  expect(outcomes(short).slice(-4)).toEqual([
    "sell-unpaid boundary.exchange@1",
    "sell-3 boundary.exchange@1",
    "sell-2 accepted",
    "sell-1 boundary.exchange@1",
  ]);
  expect(short.finalState.boundaryExchanges).toMatchObject([
    { absorbRemaining: 238, purseRemaining: 2 },
  ]);
  expect(held(short, ["basket-bettany", "can-bettany"])).toEqual([1, 12]);
});
it("settles no trade the answering grower could pay only from what the trade brings it", async () => {
  const steps = day.steps as Rec[];
  const harvested = steps.findIndex((step) => step.key === "owner-harvests");
  const run = await execute([
    ...steps.slice(0, harvested + 1),
    tend("food-for-food", "trade.offer", "bettany", {
      tradeId: "wick.trade-food",
      toActorId: "wick.corwin",
      give: { objectId: "wick.basket-bettany", kind: "food", quantity: 2 },
      want: { objectId: "wick.basket-corwin", kind: "food", quantity: 2 },
      receiveObjectId: "wick.basket-bettany",
    }),
    tend("corwin-accepts", "trade.accept", "corwin", {
      tradeId: "wick.trade-food",
      receiveObjectId: "wick.basket-corwin",
    }),
  ]);
  // Corwin holds 1 food: he cannot pay 2, though Bettany's 2 would have reached him first.
  expect(outcomes(run).slice(-2)).toEqual([
    "food-for-food accepted",
    "corwin-accepts trade.quantity@1",
  ]);
  expect(held(run, ["basket-corwin", "basket-bettany"])).toEqual([1, 2]);
});

it("tells Bettany what happened on her plot during a day away", async () => {
  const run = await tradingDay();
  const report = plotAwayReport({
    events: events(run) as never,
    objectIds: ["wick.plot-bettany", "wick.crop-bettany"],
    since: 0n,
    until: 86_500_000n,
    names: {
      "wick.bettany": "Bettany",
      "wick.corwin": "Corwin",
      "wick.plot-bettany": "her plot",
      "wick.crop-bettany": "the quickcress",
      "wick.basket-corwin": "Corwin's basket",
      "wick.basket-bettany": "her basket",
    },
  });
  expect(report.lines).toEqual([
    "Day 1 00:01 Bettany allowed Corwin to harvest and water her plot.",
    "Day 1 00:01 Corwin watered her plot with 10 water.",
    "Day 1 08:00 the quickcress reached sprout.",
    "Day 1 12:00 the quickcress ripened, yielding 3 food.",
    "Day 1 14:01 1 food moved from the quickcress to Corwin's basket.",
    "Day 1 14:01 2 food moved from the quickcress to her basket.",
  ]);
  // A trade whose id happens to spell Dellis's plot is no event on Dellis's plot.
  const renamed = events(run).map((event) =>
    String(event.type).startsWith("trade.")
      ? { ...event, payload: { ...(event.payload as Rec), tradeId: "wick.plot-dellis" } }
      : event,
  );
  const dellis = plotAwayReport({
    events: renamed as never,
    objectIds: ["wick.plot-dellis", "wick.crop-dellis"],
    since: 0n,
    until: 86_500_000n,
  });
  expect(dellis.lines.filter((line) => line.includes("trade"))).toEqual([]);
});

it("replays the thirty-day month to the committed final state", async () => {
  // The run replays its own journal; the committed hash, from an earlier run, pins the state.
  const run = await execute(scenarioNamed("wickerfold-month").steps as unknown[]);
  expect(run.replay.matches).toBe(true);
  expect(run.finalStateHash).toBe(
    "72a7ad5404b7f6a68c04c2a84663fb5915c3a9ae55448f2802108ae09488961f",
  );
});
