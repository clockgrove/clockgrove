// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 3
// test-claim: A Wickerfold guest discovers only the open plots the visitor policy shows, and a plot
//   harvest replays at the time it was decided.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { recordedVisitorFact, replayCommons } from "@clockgrove/application";
import type { WorldBehaviorPolicy, WorldState } from "@clockgrove/domain";
import {
  decideVisitorPlot,
  decideVisitorTrade,
  emptyVisitorSenses,
  resolveVisitorParty,
  resolveVisitorSource,
  sha256Hex,
} from "@clockgrove/kernel";
import { createSimulatorPackPorts, runScenario } from "@clockgrove/simulator";
import { buildWorldPack, decodeResource, parseVisitorPolicy } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { readPackDirectory, sdkSource } from "../../../packages/simulator/cli/pack-source.js";
import { writeQuietWickerfold } from "../../../packages/simulator/test/fixtures/quiet-wickerfold.js";
import { describeReferredScene, describeScene } from "../src/actor-model.js";
import { livingSceneOf } from "../src/observation.js";
import {
  discoverableOpenPlots,
  visibleGrowersPlots,
  visiblePlotSources,
} from "../src/visitor-plot.js";

// Wickerfold's open plots as the runtime reads them back: what a guest may discover, and a plot
// fact replayed from the journal at the time it was decided.
type Rec = Record<string, unknown>;
const ports = { sha256: async (bytes: Uint8Array) => sha256Hex(bytes) };
// Its growers have no working day, so a crop left alone is still there to read about.
const directory = await mkdtemp(path.join(tmpdir(), "wickerfold-plot-reads-"));
const files = await readPackDirectory(await writeQuietWickerfold(path.join(directory, "pack")));
await rm(directory, { recursive: true });
const source = sdkSource(files);
const resource = (name: string) =>
  decodeResource(source.resources[`policies/${name}.json`]!, `policies/${name}.json`) as Rec;
const policy = resource("behavior").policy as WorldBehaviorPolicy;
const visitors = resource("visitors");
const day = decodeResource(
  files.scenarios.find((file) => file.name === "wickerfold-day")!.bytes,
  "wickerfold-day.json",
) as Rec;
const built = await buildWorldPack(source, createSimulatorPackPorts(ports));
if (!built.ok) throw new Error(built.error.code);
const artifact = built.value.artifact;

function stateAt(to: bigint) {
  return afterSteps([{ key: "at", kind: "advance", mode: "fast-forward", to }]);
}

async function afterSteps(steps: unknown[]): Promise<WorldState> {
  const scenario = { ...day, assertions: [], name: "wickerfold-plot-reads", steps };
  const result = await runScenario({ artifact, source, scenario }, ports);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value.bundle.runs[0]!.finalState;
}
const STILE = "wick.plot-green-1";
const a = { personaId: "persona.a", spaceId: "wick.village" };

it("lists only the open plots whose place and things the visitor policy shows", async () => {
  const state = await stateAt(200_000n);
  const installed = (map: unknown) => ({ contentHash: "h", policy: parseVisitorPolicy(map) });
  const open = discoverableOpenPlots(policy, state, installed(visitors));
  expect(open.map((plot) => plot.id)).toEqual([
    "wick.plot-green-1",
    "wick.plot-green-2",
    "wick.plot-green-3",
    "wick.plot-green-4",
  ]);
  expect(open[0]).toMatchObject({ placeId: "wick.village", free: true });

  // A bed whose crop, can or basket the author left out of the visitor policy is not discovered.
  const hidden = {
    ...visitors,
    entities: (visitors.entities as Rec[]).filter((entity) => entity.id !== "wick.can-green-1"),
  };
  expect(discoverableOpenPlots(policy, state, installed(hidden)).map((plot) => plot.id)).toEqual([
    "wick.plot-green-2",
    "wick.plot-green-3",
    "wick.plot-green-4",
  ]);

  // Nor is one growing in a space the visitor policy does not list.
  const elsewhere = {
    ...state,
    entities: state.entities.map((entity) =>
      entity.objectId === "wick.crop-green-1" ? { ...entity, spaceId: "wick.private" } : entity,
    ),
  } as WorldState;
  expect(
    discoverableOpenPlots(policy, elsewhere, installed(visitors)).map((plot) => plot.id),
  ).not.toContain(STILE);

  // The review's case: the Stile bed in `wick.private`, that space and the bed's crop, can and
  // basket all left out of the visitor policy. Discovery speaks neither its name nor that space.
  const stile = policy.plots!.entries.find((entry) => entry.id === STILE)!;
  const farming = [stile.plantId, stile.waterObjectId, stile.foodObjectId];
  const kept = {
    ...visitors,
    spaces: (visitors.spaces as Rec[]).filter((space) => space.id !== "wick.private"),
    entities: (visitors.entities as Rec[]).filter((entity) => !farming.includes(String(entity.id))),
  };
  const told = JSON.stringify(discoverableOpenPlots(policy, elsewhere, installed(kept)));
  expect(told).not.toContain(STILE);
  expect(told).not.toContain(stile.name);
  expect(told).not.toContain("wick.private");
});

it("replays a harvest at the time it was decided, after the live clock moved on", async () => {
  // By day 6 the rain has ripened the Stile bed; its basket is made perishable to show the time.
  const grown = await stateAt(6n * 86_400_000n);
  const claim = decideVisitorPlot(policy, grown, a, { kind: "plot-claim", plotId: STILE });
  if (!claim.ok) throw new Error(claim.reason);
  const ecology = claim.state.ecology!;
  const before = {
    ...claim.state,
    ecology: {
      ...ecology,
      perishables: [...ecology.perishables, { objectId: "wick.basket-green-1", arrivedAt: null }],
    },
  } as WorldState;
  const later = (before.simulationTime + 1_000n) as WorldState["simulationTime"];
  const harvest = { kind: "plot-harvest", plotId: STILE, quantity: 1 } as const;
  const live = decideVisitorPlot(policy, { ...before, simulationTime: later }, a, harvest);
  if (!live.ok) throw new Error(live.reason);
  const basket = (state: WorldState) =>
    state.ecology!.perishables.find((entry) => entry.objectId === "wick.basket-green-1");
  expect(basket(live.state)).toEqual({ objectId: "wick.basket-green-1", arrivedAt: later });

  const replayed = replayCommons(before, {
    revision: (before.revision + 1n).toString(),
    simulationTime: later.toString(),
    fact: recordedVisitorFact(live.fact),
  });
  expect(basket(replayed)).toEqual(basket(live.state));
  expect({ ...replayed, revision: live.state.revision }).toEqual(live.state);
});

function village(state: WorldState) {
  const scope = {
    tenantId: state.tenantId,
    worldId: state.worldId,
    timelineId: state.timelineId,
    spaceId: "wick.village",
  } as Parameters<typeof livingSceneOf>[0];
  return livingSceneOf(scope, state);
}

it("remembers a harvest after granting leave", async () => {
  const steps = day.steps as Rec[];
  const grant = steps.find((step) => step.key === "grant")!;
  const state = await afterSteps([
    ...steps.slice(0, steps.findIndex((step) => step.key === "owner-harvests") + 1),
    { ...grant, key: "renew-leave" },
  ]);
  expect(state.claims?.find((claim) => claim.id === "wick.plot-bettany")?.act).toBe("allow");
  const scene = village(state);
  const told = (actorId: string) => describeScene(scene, state, { actorId, policy }).digest;
  expect(told("wick.bettany")).toContain("You last picked the crop.");
  expect(told("wick.corwin")).not.toContain("You last picked the crop.");
});

it("resolves an indirect reference when addressed by name", async () => {
  const state = await stateAt(200_000n);
  const scene = village(state);
  const focus = {
    actorId: "wick.bettany",
    policy,
    visitors: parseVisitorPolicy(visitors),
    message: "Bettany Crake, what is that thing that shows the wind?",
  };
  const base = describeScene(scene, state, focus);
  const target = "wick.weathervane";
  expect(base.things.map((item) => item.objectId)).not.toContain(target);
  const referred = await describeReferredScene(scene, state, focus, undefined, async () => ({
    picks: [target],
  }));
  expect(referred.things.map((item) => item.objectId)).toContain(target);
});

it("tells a grower the ids and state its own tending commands need, and a stranger none", async () => {
  const state = await stateAt(12n * 86_400_000n);
  const scene = village(state);
  const digest = (actorId: string, told?: WorldBehaviorPolicy, view = scene) =>
    describeScene(view, state, {
      actorId,
      ...(told !== undefined && { policy: told }),
    }).digest.split("\n");
  const bettany = digest("wick.bettany", policy);
  expect(bettany).toEqual(
    expect.arrayContaining([
      "Plot wick.plot-bettany (Bettany's quickcress plot on Lantern Lane). You hold it. You may clear spent plants, pick the crop, plant seeds and water it. Crop wick.crop-bettany: spent, ready to clear; 1 seed in its store.",
      "You carry wick.basket-bettany, holding 0 food.",
      "You carry wick.can-bettany, holding 10 water.",
      "Water is drawn, standing beside it, from wick.barrel-lane, wick.barrel-row, wick.well.",
    ]),
  );
  expect(bettany.filter((line) => line.startsWith("Plot "))).toHaveLength(1);
  const publicNames = parseVisitorPolicy({
    ...visitors,
    entities: (visitors.entities as Rec[]).map((item) =>
      item.id === "wick.well"
        ? { ...item, group: "stonework" }
        : item.id === "wick.whistle"
          ? { ...item, discoverBy: "touch" }
          : item,
    ),
  });
  const character = (id: string) => ({
    kind: "character" as const,
    objectId: state.entities.find((e) => e.objectId === id)!.objectId,
  });
  const helper = describeScene(
    scene,
    {
      ...state,
      deliveries: [
        {
          deliveryId: "delivery-1",
          debtor: character("wick.bettany"),
          creditor: character("wick.ansel"),
          give: { objectId: "wick.whistle" },
          offeredBy: "debtor",
          offeredAt: state.simulationTime,
          deadline: state.simulationTime,
          nextAt: state.simulationTime,
          remaining: 1,
        },
      ],
      trades: [
        {
          tradeId: "trade-1",
          actorId: "wick.bettany",
          toActorId: "wick.ansel",
          deadline: state.simulationTime,
          give: { objectId: "wick.well" },
          want: { objectId: "wick.barrel-row" },
        },
      ],
      plots: state.plots!.map((plot) =>
        plot.plotId === "wick.plot-bettany"
          ? { ...plot, grants: [{ actorId: "wick.ansel", uses: ["harvest", "water"] }] }
          : plot,
      ),
    },
    { actorId: "wick.ansel", policy, visitors: publicNames, message: "stonework" },
  );
  expect(helper.digest).toContain(
    "Bettany Crake (wick.bettany) holds it and lets you pick the crop and water it.",
  );
  expect(helper.digest).toContain(
    "Delivery delivery-1 (pending): owed to you by Bettany Crake (wick.bettany), something (wick.whistle)",
  );
  expect(helper.digest).toContain(
    "Offer trade-1 to you from Bettany Crake (wick.bettany): the whole of stonework (wick.well) for the whole of Millbrook Row rain barrel (wick.barrel-row).",
  );
  expect(helper.things[0]).toEqual({ objectId: "wick.well", label: "stonework" });
  expect(helper.digest).not.toMatch(/village well|willow whistle/u);
  expect(Buffer.byteLength(helper.digest)).toBeLessThanOrEqual(8192);
  expect(digest("wick.bettany").join("\n")).not.toContain("asking for or giving permission");
  // Neither someone with no plot nor a world whose policy is not given hears of any.
  for (const lines of [digest("wick.weathervane", policy), digest("wick.bettany")])
    expect(lines.filter((line) => /^(Plot|You carry|Water is) /u.test(line))).toEqual([]);
  // What the authorized scene leaves out is not told: the crop, the basket and the well.
  const kept = ["wick.crop-bettany", "wick.basket-bettany", "wick.well"];
  const veiled = {
    ...scene,
    entities: scene.entities.filter((entity) => !kept.includes(entity.objectId)),
  };
  expect(
    digest("wick.bettany", policy, veiled).filter((line) => /^(Plot|You carry|Water)/u.test(line)),
  ).toEqual([
    "You carry wick.can-bettany, holding 10 water.",
    "Water is drawn, standing beside it, from wick.barrel-lane, wick.barrel-row.",
  ]);
});

it("warns a grower that its own claim is about to lapse, and once it has, what it may claim", async () => {
  const told = async (days: bigint, hidden: string[] = []) => {
    const state = await stateAt(days * 86_400_000n);
    const { tenantId, worldId, timelineId } = state;
    const scope = { tenantId, worldId, timelineId, spaceId: "wick.village" };
    const scene = livingSceneOf(scope as Parameters<typeof livingSceneOf>[0], state);
    const entities = scene.entities.filter((entity) => !hidden.includes(entity.objectId));
    return describeScene({ ...scene, entities }, state, { actorId: "wick.bettany", policy })
      .digest.split("\n")
      .filter((line) => /claim/u.test(line));
  };
  expect(await told(28n)).toEqual([]);
  // It knows its own claim even when it cannot see its plot.
  expect(await told(30n, ["wick.crop-bettany"])).toEqual([
    "The claim on your plot wick.plot-bettany (Bettany's quickcress plot on Lantern Lane) lapses at Day 36 00:01 unless it is tended.",
  ]);
  expect(await told(36n)).toContain(
    "Plot wick.plot-bettany (Bettany's quickcress plot on Lantern Lane) has no holder; you may claim it.",
  );

  // A pack may give one grower several plots: the second is warned of though the first was tended.
  const [first, second] = policy.plots!.entries.filter((plot) => plot.ownerActorId !== undefined);
  const grower = first!.ownerActorId!;
  const entries = policy.plots!.entries.map((plot) =>
    plot === second ? { ...plot, ownerActorId: grower } : plot,
  );
  const state = await stateAt(30n * 86_400_000n);
  const { tenantId, worldId, timelineId } = state;
  const scope = { tenantId, worldId, timelineId, spaceId: "wick.village" };
  const claims = state.claims!.map((claim) =>
    claim.id === first!.id
      ? {
          ...claim,
          warnAt: claim.warnAt + 86_400_000n * 9n,
          deadline: claim.deadline + 86_400_000n * 9n,
        }
      : claim,
  ) as WorldState["claims"];
  const { digest } = describeScene(
    livingSceneOf(scope as Parameters<typeof livingSceneOf>[0], state),
    { ...state, claims } as WorldState,
    {
      actorId: grower,
      policy: { ...policy, plots: { ...policy.plots!, entries } },
    },
  );
  expect(digest.split("\n").filter((line) => line.startsWith("The claim on"))).toEqual([
    `The claim on your plot ${second!.id} (${second!.name}) lapses at Day 36 00:01 unless it is tended.`,
  ]);
});

it("shows a grower's plot, and takes its grower's name, only as the visitor's own senses do", async () => {
  const state = await stateAt(200_000n);
  type Sight = Parameters<typeof visiblePlotSources>[3];
  const personaId = a.personaId as Sight["observer"]["personaId"];
  const spaceId = a.spaceId as NonNullable<Sight["anchor"]>;
  const claim = decideVisitorPlot(policy, state, a, { kind: "plot-claim", plotId: STILE });
  if (!claim.ok) throw new Error(claim.reason);
  const told = (id: string, change: Rec, found = false) => {
    const map = parseVisitorPolicy({
      ...visitors,
      entities: (visitors.entities as Rec[]).map((entity) =>
        entity.id === id ? { ...entity, ...change } : entity,
      ),
    });
    const objectId = id as Sight["observer"]["senses"]["burning"][number];
    const discoveries = found ? [{ kind: "discovered" as const, personaId, objectId }] : [];
    const observer = { personaId, senses: { ...emptyVisitorSenses, discoveries } };
    const partyOf = (operand: string) =>
      resolveVisitorParty(map, { state, possessions: [] }, { ...observer, spaceId }, operand);
    return {
      plot: visibleGrowersPlots(policy, state, { contentHash: "h", policy: map }, observer).find(
        (plot) => plot.id === "wick.plot-bettany",
      ),
      allow: (operand: string) =>
        decideVisitorPlot(
          policy,
          claim.state,
          { ...a, partyOf },
          { kind: "plot-allow", plotId: STILE, personaId: operand, uses: ["water"] },
        ),
      offer: (to: string) =>
        decideVisitorTrade(
          policy,
          claim.state,
          { ...a, partyOf },
          {
            kind: "trade-offer",
            to,
            give: "water",
            giveQuantity: 1,
            want: "food",
            wantQuantity: 1,
          },
        ),
    };
  };
  const bettany = "wick.bettany";
  const handle = expect.stringMatching(/^visitor-object-\d+$/u);
  expect(told(bettany, {}).plot).toMatchObject({ growerId: bettany, cropId: "wick.crop-bettany" });
  for (const id of [bettany, "wick.crop-bettany"])
    for (const change of [{ discoverBy: "touch" }, { group: "folk" }])
      expect(told(id, change).plot).toBeUndefined();
  expect(told("wick.crop-bettany", { discoverBy: "touch" }, true).plot).toMatchObject({
    growerId: bettany,
    cropId: handle,
  });

  // An undiscovered grower answers to no id, so none confirms who tends the plot.
  const hidden = told(bettany, { discoverBy: "touch" });
  expect(hidden.allow(bettany)).toMatchObject({ code: "invalid-helper" });
  expect(hidden.offer(bettany)).toMatchObject({ code: "unknown-party" });
  // Found, it goes by its public handle.
  const found = told(bettany, { discoverBy: "touch" }, true);
  expect(found.plot).toMatchObject({ growerId: handle });
  expect(found.offer(bettany)).toMatchObject({ code: "unknown-party" });
  expect(found.allow(found.plot!.growerId)).toMatchObject({ code: "unwilling" });
  expect(found.offer(found.plot!.growerId)).toMatchObject({
    fact: { offer: { toActorId: bettany } },
  });
});

it("lists and resolves a well only as the visitor's own senses show it", async () => {
  const state = await stateAt(200_000n);
  type Sight = Parameters<typeof visiblePlotSources>[3];
  const personaId = a.personaId as Sight["observer"]["personaId"];
  const village = a.spaceId as NonNullable<Sight["anchor"]>;
  const well = "wick.well" as Sight["observer"]["senses"]["burning"][number];
  const told = (change: Rec, discovered = false, anchor: Sight["anchor"] = village) => {
    const map = parseVisitorPolicy({
      ...visitors,
      entities: (visitors.entities as Rec[]).map((entity) =>
        entity.id === well ? { ...entity, ...change } : entity,
      ),
    });
    const discoveries = discovered
      ? [{ kind: "discovered" as const, personaId, objectId: well }]
      : [];
    const observer = { personaId, senses: { ...emptyVisitorSenses, discoveries } };
    const sight = { policy: map, anchor, possessions: [], observer };
    return {
      listed: visiblePlotSources(policy, state, a.spaceId, sight).filter(
        (source) => !source.id.startsWith("wick.barrel-"),
      ),
      resolve: (operand: string) =>
        resolveVisitorSource(
          map,
          { state, possessions: [] },
          { ...observer, spaceId: village },
          operand,
        ),
    };
  };
  const water = state.entities.find((entity) => entity.objectId === well)!.resource!.quantity;
  const open = told({});
  expect(open.listed).toEqual([{ id: well, name: "the village well", water }]);
  expect(open.resolve(well)).toBe(well);

  const hidden = told({ discoverBy: "touch" });
  expect(hidden.listed).toEqual([]);
  expect(hidden.resolve(well)).toBeUndefined();
  // Found, it goes by its public handle and never its private id.
  const found = told({ discoverBy: "touch" }, true);
  expect(found.listed).toEqual([
    { id: expect.stringMatching(/^visitor-object-\d+$/u), name: "the village well", water },
  ]);
  expect(found.resolve(found.listed[0]!.id)).toBe(well);
  expect(found.resolve(well)).toBeUndefined();

  const grouped = told({ group: "stonework" });
  expect(grouped.listed).toEqual([]);
  expect(grouped.resolve(well)).toBeUndefined();
  // Nor does a visitor who is nowhere see any.
  expect(told({}, false, null).listed).toEqual([]);
});
