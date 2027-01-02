// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 12
// test-claim: Wickerfold growers clear, replant from seed their harvests yield and refill cans at
//  the well and barrels, under the owner's grants, reported while away, and the month replays
import {
  describePlotRefusal,
  describeWaterRefusal,
  type WorldBehaviorPolicy,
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
import { quietWickerfold } from "./fixtures/quiet-wickerfold.js";

// Its growers have no working day here, so each command is the test's own.
type Rec = Record<string, unknown>;
type Source = typeof pack.source;
const ports = { sha256: async (bytes: Uint8Array) => sha256Hex(bytes) };
const pack = await quietWickerfold();
const POLICY = "policies/behavior.json";
const TAMSIN = "actors/players/tamsin.json";
const policy = (decodeResource(pack.source.resources[POLICY]!, POLICY) as { policy: Rec })
  .policy as unknown as WorldBehaviorPolicy;
const scenarioNamed = (name: string) =>
  pack.scenarios.find((file) => file.name === name)!.document as Rec;
const day = scenarioNamed("wickerfold-day");

async function build(source: Source) {
  const built = await buildWorldPack(source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(built.error.code);
  return built.value.artifact;
}
const artifact = await build(pack.source);

/** Wickerfold where Bettany's plot starts with no seed and Tamsin stands beside the well. */
const variant = () =>
  altered((text) =>
    text.replace('"plantId":"wick.crop-bettany","seeds":1', '"plantId":"wick.crop-bettany"'),
  );

/** Wickerfold with its behaviour policy changed, Tamsin beside the well and a bare transfer bound. */
async function altered(change: (policy: string) => string) {
  const source = structuredClone(pack.source);
  const manifest = source.manifest as {
    policies: Rec[];
    actors: Rec[];
    capabilities: { id: string; commands: Rec[] }[];
    expectedSeedProjectionHash: string;
  };
  manifest.capabilities
    .find(({ id }) => id === "wick.tend")!
    .commands.push({
      type: "resource.transfer",
      version: 1,
    });
  const edit = async (path: string, entries: Rec[], change: (text: string) => string) => {
    const text = change(new TextDecoder().decode(source.resources[path]));
    source.resources[path] = new TextEncoder().encode(text);
    entries.find((entry) => entry.path === path)!.sha256 = await sha256Hex(source.resources[path]!);
  };
  await edit(POLICY, manifest.policies, change);
  await edit(TAMSIN, manifest.actors, (text) =>
    text.replace(
      '[{"$bigint":"20000"},{"$bigint":"16000"}]',
      '[{"$bigint":"20000"},{"$bigint":"22000"}]',
    ),
  );
  const preview = await previewSeedProjection(source, ports);
  if (!preview.ok) throw new Error(JSON.stringify(preview.error));
  manifest.expectedSeedProjectionHash = preview.value.actual;
  return { source, artifact: await build(source) };
}

async function execute(steps: unknown[], source = pack.source, art = artifact) {
  const scenario = { ...day, assertions: [], name: "wickerfold-replant", steps };
  const result = await runScenario({ artifact: art, source, scenario }, ports);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value.bundle.runs[0]!;
}
type Run = Awaited<ReturnType<typeof execute>>;
const tend = (key: string, type: string, actor: string, payload: Rec) => ({
  key,
  kind: "command",
  type,
  version: 1,
  payload: { actorId: `wick.${actor}`, ...payload },
  via: { actor: `wick.${actor}`, capability: "wick.tend@1" },
});
const PLOT = { plotId: "wick.plot-bettany" };
const until = (key: string, to: bigint) => ({ key, kind: "advance", mode: "fast-forward", to });
const clear = (key: string, actor: string) => tend(key, "plot.clear", actor, PLOT);
const plant = (key: string, actor: string) => tend(key, "plot.plant", actor, PLOT);
const water = (key: string, actor: string, quantity = 10, plot = actor) =>
  tend(key, "plot.water", actor, {
    plotId: `wick.plot-${plot}`,
    fromObjectId: `wick.can-${actor}`,
    quantity,
  });
const draw = (key: string, actor: string, source: string) =>
  tend(key, "water.draw", actor, {
    sourceObjectId: `wick.${source}`,
    vesselObjectId: `wick.can-${actor}`,
  });
const grant = (key: string, grantee: string, uses: string[]) =>
  tend(key, "plot.grant", "bettany", { ...PLOT, granteeActorId: `wick.${grantee}`, uses });
const SPOILED = until("spoiled", 691_300_000n);
const events = (run: { events: unknown }) => run.events as unknown as Rec[];
const outcomes = (run: Run) =>
  run.commands
    .filter((command) => command.role === "command")
    .map((command) => {
      const outcome = command.outcome as Rec;
      return `${command.step} ${outcome.status === "accepted" ? "accepted" : (outcome.check ?? outcome.code)}`;
    });
const refusal = (run: Run, step: string) =>
  run.commands.find((command) => command.step === step)!.outcome as never;
const held = (run: Run, ids: string[]) =>
  ids.map(
    (id) => run.finalState.entities.find((e) => e.objectId === `wick.${id}`)!.resource!.quantity,
  );
const plotOf = (run: Run, plotId = PLOT.plotId) =>
  run.finalState.plots!.find((entry) => entry.plotId === plotId)!;
const crop = (run: Run, id = "wick.crop-bettany") =>
  run.finalState.ecology!.plants.find((entry) => entry.objectId === id)!;
const OWNED = "Plot Bettany's quickcress plot on Lantern Lane belongs to wick.bettany";

let month: Promise<Run> | undefined;
const monthRun = () => (month ??= execute(scenarioNamed("wickerfold-month").steps as unknown[]));

it("clears a spent plot and plants it from its seed, refusing an occupied plot, no seed or someone else's plot", async () => {
  const run = await execute([
    plant("corwin-plants-early", "corwin"),
    plant("plants-occupied", "bettany"),
    clear("clears-growing", "bettany"),
    water("waters", "bettany"),
    SPOILED,
    clear("clears", "bettany"),
    clear("clears-again", "bettany"),
    plant("corwin-plants", "corwin"),
    plant("plants", "bettany"),
    plant("plants-again", "bettany"),
  ]);
  expect(outcomes(run)).toEqual([
    "corwin-plants-early plot.permission@1",
    "plants-occupied plot.occupied@1",
    "clears-growing plot.spent@1",
    "waters accepted",
    "clears accepted",
    "clears-again plot.fallow@1",
    "corwin-plants plot.permission@1",
    "plants accepted",
    "plants-again plot.occupied@1",
  ]);
  // The one seed of the starting stock is used up and the crop starts again as a seed.
  expect(plotOf(run)).toEqual({
    plotId: "wick.plot-bettany",
    grants: [],
    lastCropAct: { actorId: "wick.bettany", act: "plant" },
  });
  expect(crop(run)).toMatchObject({ stage: 0, growingMs: 0n });
  expect(
    policy.ecology!.plants.find((p) => p.objectId === "wick.crop-bettany")!.stages[0]!.name,
  ).toBe("seed");
  const planted = events(run).filter((event) => String(event.type).startsWith("plot.planted"));
  expect(planted.map((event) => event.payload)).toEqual([
    { plotId: "wick.plot-bettany", actorId: "wick.bettany", plantId: "wick.crop-bettany" },
  ]);

  const empty = await variant();
  const unseeded = await execute(
    [water("waters", "bettany"), SPOILED, clear("clears", "bettany"), plant("plants", "bettany")],
    empty.source,
    empty.artifact,
  );
  expect(outcomes(unseeded)).toEqual(["waters accepted", "clears accepted", "plants plot.seed@1"]);
  expect(
    [
      [run, "plants-occupied"],
      [run, "corwin-plants"],
      [run, "clears-growing"],
      [unseeded, "plants"],
    ].map(([from, step]) =>
      describePlotRefusal(policy, PLOT, refusal(from as Run, step as string)),
    ),
  ).toEqual([
    `${OWNED}; it already has a crop, so clear it before planting.`,
    `${OWNED}, who has not allowed you to plant it.`,
    `${OWNED}; its crop is still growing or holds food, so it cannot be cleared yet.`,
    `${OWNED}; it has no seed left to plant.`,
  ]);
});

it("yields seed at harvest and starts with a stock, every seed journaled", async () => {
  const harvest = (key: string, quantity: number) =>
    tend(key, "plot.harvest", "bettany", {
      ...PLOT,
      toObjectId: "wick.basket-bettany",
      quantity,
    });
  const run = await execute([
    water("waters", "bettany"),
    until("ripe", 50_500_000n),
    harvest("picks-2", 2),
    harvest("picks-1", 1),
  ]);
  expect(outcomes(run).every((line) => line.endsWith("accepted"))).toBe(true);
  const gathered = events(run).filter((event) => event.type === "plot.seeds-gathered");
  expect(gathered.map((event) => (event.payload as Rec).quantity)).toEqual([2, 1]);
  expect(plotOf(run).seeds).toBe(4);
  expect(held(run, ["basket-bettany", "crop-bettany"])).toEqual([3, 0]);

  // Over the month, each store is its starting stock plus the seed journaled in, less the seed
  // journaled out: no seed appears without a cause.
  const monthly = await monthRun();
  const stores = policy.plots!.entries.map((plot) => {
    const caused = events(monthly).filter((event) => (event.payload as Rec).plotId === plot.id);
    const sum = (type: string, each: (payload: Rec) => number) =>
      caused
        .filter((event) => event.type === type)
        .reduce((total, event) => total + each(event.payload as Rec), 0);
    return {
      plotId: plot.id,
      journaled:
        (plot.seeds ?? 0) +
        sum("plot.seeds-gathered", (payload) => payload.quantity as number) -
        sum("plot.planted", () => 1),
      held: plotOf(monthly, plot.id).seeds ?? 0,
    };
  });
  expect(stores.filter((store) => store.journaled !== store.held)).toEqual([]);
  expect(stores.filter((store) => store.plotId.startsWith("wick.plot-green"))).toEqual(
    [1, 2, 3, 4].map((n) => ({ plotId: `wick.plot-green-${n}`, journaled: 1, held: 1 })),
  );
  expect(plotOf(monthly, "wick.plot-corwin").seeds).toBe(6);
});

it("fills a carried can from a barrel or the well, refusing an empty source, a full can or a far one", async () => {
  const run = await execute([
    draw("draws-dry-barrel", "merrow", "barrel-lane"),
    draw("draws-far", "bettany", "well"),
    water("waters-4", "merrow", 4),
    until("after-rain", 432_100_000n),
    draw("tops-up", "merrow", "barrel-lane"),
    draw("draws-full", "merrow", "barrel-lane"),
    water("waters-a", "merrow"),
    draw("refills-a", "merrow", "barrel-lane"),
    water("waters-b", "merrow"),
    draw("refills-b", "merrow", "barrel-lane"),
    water("waters-c", "merrow"),
    draw("drains", "merrow", "barrel-lane"),
    draw("draws-drained", "merrow", "barrel-lane"),
  ]);
  expect(outcomes(run)).toEqual([
    "draws-dry-barrel water.empty@1",
    "draws-far water.reach@1",
    "waters-4 accepted",
    "tops-up accepted",
    "draws-full water.full@1",
    "waters-a accepted",
    "refills-a accepted",
    "waters-b accepted",
    "refills-b accepted",
    "waters-c accepted",
    "drains accepted",
    "draws-drained water.empty@1",
  ]);
  // Each draw moves what the can has room for, at most what the barrel holds: 4, 10, 10, then 6.
  const drawn = events(run).filter(
    (event) =>
      event.type === "resource.transferred" &&
      (event.payload as Rec).fromObjectId === "wick.barrel-lane",
  );
  expect(drawn.map((event) => (event.payload as Rec).quantity)).toEqual([4, 10, 10, 6]);
  expect(held(run, ["barrel-lane", "can-merrow"])).toEqual([0, 6]);
  const said = (step: string, source: string, actor = "merrow") =>
    describeWaterRefusal(
      { sourceObjectId: `wick.${source}`, vesselObjectId: `wick.can-${actor}` },
      refusal(run, step),
    );
  expect([
    said("draws-dry-barrel", "barrel-lane"),
    said("draws-full", "barrel-lane"),
    said("draws-far", "well", "bettany"),
  ]).toEqual([
    "wick.barrel-lane is empty.",
    "wick.can-merrow is already full.",
    "You are too far from wick.well to draw from it.",
  ]);

  const beside = await variant();
  const well = await execute(
    [water("waters", "tamsin"), draw("draws", "tamsin", "well")],
    beside.source,
    beside.artifact,
  );
  expect(outcomes(well)).toEqual(["waters accepted", "draws accepted"]);
  expect(held(well, ["well", "can-tamsin"])).toEqual([1190, 10]);
});

it("gathers seed only from food its crop grew, within the store, and draws to the lower capacity", async () => {
  const pick = (key: string, quantity: number) =>
    tend(key, "plot.harvest", "bettany", {
      ...PLOT,
      toObjectId: "wick.basket-bettany",
      quantity,
    });
  const RIPE = until("ripe", 50_500_000n);
  // Food put back on a plot's plant is refused, and so is a harvest of a cleared plot: seed comes
  // only from what the crop grew.
  const bound = await altered((text) => text);
  const putBack = await execute(
    [
      water("waters", "bettany"),
      RIPE,
      pick("picks", 3),
      {
        key: "puts-back",
        kind: "command",
        type: "resource.transfer",
        version: 1,
        payload: {
          fromObjectId: "wick.basket-bettany",
          toObjectId: "wick.crop-bettany",
          kind: "food",
          quantity: 1,
        },
        via: { actor: "wick.bettany", capability: "wick.tend@1" },
      },
      clear("clears", "bettany"),
      pick("picks-cleared", 1),
    ],
    bound.source,
    bound.artifact,
  );
  expect(outcomes(putBack)).toEqual([
    "waters accepted",
    "picks accepted",
    "puts-back plot.crop@1",
    "clears accepted",
    "picks-cleared plot.fallow@1",
  ]);
  expect(plotOf(putBack).seeds).toBe(4);
  expect(held(putBack, ["basket-bettany", "crop-bettany"])).toEqual([3, 0]);
  expect(
    ["puts-back", "picks-cleared"].map((step) =>
      describePlotRefusal(policy, PLOT, refusal(putBack, step)),
    ),
  ).toEqual([`${OWNED}; only its crop puts food on it.`, `${OWNED}; it is already clear.`]);

  // A harvest whose seed would overflow the store is refused and leaves the crop as it was.
  const brimming = await altered((text) =>
    text.replace(
      '"plantId":"wick.crop-bettany","seeds":1',
      `"plantId":"wick.crop-bettany","seeds":${Number.MAX_SAFE_INTEGER}`,
    ),
  );
  const full = await execute(
    [water("waters", "bettany"), RIPE, pick("picks", 1)],
    brimming.source,
    brimming.artifact,
  );
  expect(outcomes(full)).toEqual(["waters accepted", "picks plot.quantity@1"]);
  expect(held(full, ["basket-bettany", "crop-bettany"])).toEqual([0, 3]);
  expect(plotOf(full).seeds).toBe(Number.MAX_SAFE_INTEGER);

  // A can that is also a smaller ecology water holder fills only to that holder's capacity.
  const holder = await altered((text) =>
    text
      .replace(
        '{"capacity":10,"objectId":"wick.can-merrow"}',
        '{"capacity":15,"objectId":"wick.can-merrow"}',
      )
      .replace(
        '"objectId":"wick.barrel-row"}]',
        '"objectId":"wick.barrel-row"},{"capacity":10,"catchment":0,"evaporationPerHour":0,"objectId":"wick.can-merrow"}]',
      ),
  );
  const capped = await execute(
    [
      water("waters-4", "merrow", 4),
      until("after-rain", 432_100_000n),
      draw("tops-up", "merrow", "barrel-lane"),
      draw("draws-full", "merrow", "barrel-lane"),
    ],
    holder.source,
    holder.artifact,
  );
  expect(outcomes(capped)).toEqual([
    "waters-4 accepted",
    "tops-up accepted",
    "draws-full water.full@1",
  ]);
  expect(held(capped, ["can-merrow"])).toEqual([10]);
});

let helped: Promise<Run> | undefined;
const helpedRun = () =>
  (helped ??= execute([
    water("waters", "bettany"),
    SPOILED,
    clear("corwin-clears-early", "corwin"),
    grant("allows-clear", "corwin", ["clear"]),
    clear("corwin-clears", "corwin"),
    plant("corwin-plants-early", "corwin"),
    grant("allows-plant", "corwin", ["clear", "plant"]),
    plant("corwin-plants", "corwin"),
  ]));

it("lets a helper plant and clear only once the owner allows it", async () => {
  const run = await helpedRun();
  expect(outcomes(run)).toEqual([
    "waters accepted",
    "corwin-clears-early plot.permission@1",
    "allows-clear accepted",
    "corwin-clears accepted",
    "corwin-plants-early plot.permission@1",
    "allows-plant accepted",
    "corwin-plants accepted",
  ]);
  expect(
    ["corwin-clears-early", "corwin-plants-early"].map((step) =>
      describePlotRefusal(policy, PLOT, refusal(run, step)),
    ),
  ).toEqual([
    `${OWNED}, who has not allowed you to clear it.`,
    `${OWNED}, who has not allowed you to plant it.`,
  ]);
  expect(plotOf(run)).toEqual({
    plotId: "wick.plot-bettany",
    grants: [{ actorId: "wick.corwin", uses: ["clear", "plant"] }],
    lastCropAct: { actorId: "wick.corwin", act: "plant" },
  });
  expect(crop(run)).toMatchObject({ stage: 0, growingMs: 0n });
});

it("tells the owner who cleared and planted their plot while they were away", async () => {
  const run = await helpedRun();
  const report = plotAwayReport({
    events: events(run) as never,
    objectIds: ["wick.plot-bettany", "wick.crop-bettany"],
    since: 600_000_000n,
    until: 700_000_000n,
    names: {
      "wick.bettany": "Bettany",
      "wick.corwin": "Corwin",
      "wick.plot-bettany": "her plot",
      "wick.crop-bettany": "the quickcress",
    },
  });
  expect(report.lines).toEqual([
    "Day 9 00:01 Bettany allowed Corwin to clear her plot.",
    "Day 9 00:01 Corwin cleared her plot.",
    "Day 9 00:01 Bettany allowed Corwin to clear and plant her plot.",
    "Day 9 00:01 Corwin planted her plot again.",
  ]);
});

it("replays a month of replanting and refilling", async () => {
  const run = await monthRun();
  expect(outcomes(run).filter((line) => !line.endsWith("accepted"))).toEqual([]);
  const count = (type: string) => events(run).filter((event) => event.type === type).length;
  expect([count("plot.cleared"), count("plot.planted"), count("plot.seeds-gathered")]).toEqual([
    16, 16, 8,
  ]);
  const drawn = events(run).filter(
    (event) =>
      event.type === "resource.transferred" &&
      String((event.payload as Rec).fromObjectId).startsWith("wick.barrel-"),
  );
  expect(drawn.map((event) => event.payload)).toEqual([
    {
      fromObjectId: "wick.barrel-lane",
      toObjectId: "wick.can-merrow",
      kind: "water",
      quantity: 10,
    },
    { fromObjectId: "wick.barrel-row", toObjectId: "wick.can-ansel", kind: "water", quantity: 10 },
  ]);
  // The run replays its own journal; the committed hash, from an earlier run, pins the state.
  expect(run.replay.matches).toBe(true);
  expect(run.finalStateHash).toBe(
    "a43a4d94d4793eb7b44d05b877d4b8d46b4dd5ca75b070021dd69a6c344e5899",
  );
});
