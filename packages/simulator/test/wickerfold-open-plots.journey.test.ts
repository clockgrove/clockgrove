import {
  EnvironmentValidationError,
  validatePlots,
  type WorldBehaviorPolicy,
  type WorldState,
} from "@clockgrove/domain";
import { applyVisitorPlotFact, decideVisitorPlot, sha256Hex } from "@clockgrove/kernel";
import { buildWorldPack, decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { createSimulatorPackPorts, previewSeedProjection, runScenario } from "../src/index.js";
import { quietWickerfold } from "./fixtures/quiet-wickerfold.js";

// Wickerfold's open plots on the green, apart from wickerfold.journey.test.ts to keep each file
// within its per-file time budget.
// Its growers have no working day here, so each command is the test's own.
type Rec = Record<string, unknown>;
const ports = { sha256: async (bytes: Uint8Array) => sha256Hex(bytes) };
const pack = await quietWickerfold();
const POLICY = "policies/behavior.json";
const policy = (decodeResource(pack.source.resources[POLICY]!, POLICY) as { policy: Rec })
  .policy as unknown as WorldBehaviorPolicy;
const day = pack.scenarios.find((file) => file.name === "wickerfold-day")!.document as Rec;

async function build(source: typeof pack.source) {
  const built = await buildWorldPack(source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(built.error.code);
  return built.value.artifact;
}
const artifact = await build(pack.source);

async function execute(steps: unknown[], source = pack.source, art = artifact) {
  const scenario = { ...day, assertions: [], name: "wickerfold-journey", steps };
  const result = await runScenario({ artifact: art, source, scenario }, ports);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value.bundle.runs[0]!;
}
const until = (key: string, to: bigint) => ({ key, kind: "advance", mode: "fast-forward", to });

/** Wickerfold with `from` replaced by `to` in its behavior policy, built for `execute`. */
async function variant(from: string, to: string) {
  const source = structuredClone(pack.source);
  const text = new TextDecoder().decode(source.resources[POLICY]);
  expect(text).toContain(from);
  source.resources[POLICY] = new TextEncoder().encode(text.replace(from, to));
  const manifest = source.manifest as { policies: Rec[]; expectedSeedProjectionHash: string };
  manifest.policies.find((entry) => entry.path === POLICY)!.sha256 = await sha256Hex(
    source.resources[POLICY]!,
  );
  const preview = await previewSeedProjection(source, ports);
  if (!preview.ok) throw new Error(JSON.stringify(preview.error));
  manifest.expectedSeedProjectionHash = preview.value.actual;
  return { source, artifact: await build(source) };
}

it("lets a visitor clear a spent open plot and plant it from its seed, and keeps each plot's can and basket its own and in place", async () => {
  const STILE = "wick.plot-green-1";
  const a = { personaId: "persona.a", spaceId: "wick.village" };
  const clear = { kind: "plot-clear", plotId: STILE } as const;
  const plant = { kind: "plot-plant", plotId: STILE } as const;
  const plotOf = (state: WorldState) => state.plots!.find((entry) => entry.plotId === STILE)!;
  const claimed = (state: WorldState) => {
    const claim = decideVisitorPlot(policy, state, a, { kind: "plot-claim", plotId: STILE });
    if (!claim.ok) throw new Error(claim.reason);
    return claim.state;
  };
  const crop = (state: WorldState) =>
    state.ecology!.plants.find((entry) => entry.objectId === "wick.crop-green-1")!;

  // A crop still to yield is neither cleared nor planted over; a stranger may do neither.
  const fresh = claimed((await execute([until("tick", 200_000n)])).finalState);
  expect(decideVisitorPlot(policy, fresh, a, clear)).toMatchObject({ ok: false, code: "growing" });
  expect(decideVisitorPlot(policy, fresh, a, plant)).toMatchObject({ ok: false, code: "occupied" });
  const b = { ...a, personaId: "persona.b" };
  for (const action of [clear, plant])
    expect(decideVisitorPlot(policy, fresh, b, action)).toMatchObject({
      ok: false,
      code: "not-allowed",
    });

  // Left alone, the rain grows the bed and it has spoiled by day 12; its holder clears it, then
  // plants its one starting seed, from the first stage.
  const later = (await execute([until("spoiled", 12n * 86_400_000n)])).finalState;
  expect(crop(later).stage).toBe(3);
  const spent = claimed(later);
  const cleared = decideVisitorPlot(policy, spent, a, clear);
  if (!cleared.ok) throw new Error(cleared.reason);
  expect(plotOf(cleared.state)).toMatchObject({ fallow: true, seeds: 1 });
  expect(applyVisitorPlotFact(spent, cleared.fact)).toEqual(cleared.state);
  expect(decideVisitorPlot(policy, cleared.state, a, clear)).toMatchObject({ code: "fallow" });
  expect(
    decideVisitorPlot(policy, cleared.state, a, {
      kind: "plot-harvest",
      plotId: STILE,
      quantity: 1,
    }),
  ).toMatchObject({ code: "fallow" });
  const seedless = {
    ...cleared.state,
    plots: cleared.state.plots!.map(({ seeds: _seeds, ...plot }) => plot),
  } as WorldState;
  expect(decideVisitorPlot(policy, seedless, a, plant)).toMatchObject({
    code: "no-seed",
    reason: "The Stile bed, an open quickcress plot on the green has no seed left to plant.",
  });
  const planted = decideVisitorPlot(policy, cleared.state, a, plant);
  if (!planted.ok) throw new Error(planted.reason);
  expect(crop(planted.state)).toMatchObject({ stage: 0, growingMs: 0n });
  expect(plotOf(planted.state)).toEqual({
    plotId: STILE,
    grants: [],
    holderPersonaId: a.personaId,
  });
  expect(applyVisitorPlotFact(cleared.state, planted.fact)).toEqual(planted.state);
  expect(decideVisitorPlot(policy, planted.state, a, plant)).toMatchObject({ code: "occupied" });

  // The can fills from the well by what it lacks, or what the well has left, and no further.
  const fill = { kind: "plot-fill", plotId: STILE, sourceObjectId: "wick.well" } as const;
  const water = (state: WorldState, id: string) =>
    state.entities.find((entry) => entry.objectId === id)!.resource!.quantity;
  const withEntity = (state: WorldState, id: string, change: Rec) =>
    ({
      ...state,
      entities: state.entities.map((entry) =>
        entry.objectId === id ? { ...entry, ...change } : entry,
      ),
    }) as WorldState;
  expect(decideVisitorPlot(policy, fresh, a, fill)).toMatchObject({ code: "full" });
  const poured = decideVisitorPlot(policy, fresh, a, {
    kind: "plot-water",
    plotId: STILE,
    quantity: 7,
  });
  if (!poured.ok) throw new Error(poured.reason);
  const well = water(fresh, "wick.well");
  const filled = decideVisitorPlot(policy, poured.state, a, fill);
  if (!filled.ok) throw new Error(filled.reason);
  expect(water(filled.state, "wick.can-green-1")).toBe(10);
  expect(water(filled.state, "wick.well")).toBe(well - 7);
  expect(applyVisitorPlotFact(poured.state, filled.fact)).toEqual(filled.state);
  const holding = (quantity: number) =>
    withEntity(poured.state, "wick.well", { resource: { kind: "water", quantity } });
  expect(decideVisitorPlot(policy, holding(2), a, fill)).toMatchObject({ fact: { quantity: 2 } });
  expect(decideVisitorPlot(policy, holding(0), a, fill)).toMatchObject({ code: "empty" });
  expect(
    decideVisitorPlot(
      policy,
      withEntity(poured.state, "wick.well", { spaceId: "wick.elsewhere" }),
      a,
      fill,
    ),
  ).toMatchObject({ code: "too-far", reason: "You are too far from that to draw from it." });
  expect(
    decideVisitorPlot(policy, poured.state, a, { ...fill, sourceObjectId: "wick.can-green-2" }),
  ).toMatchObject({ code: "not-source" });

  // No two plots share a can or basket.
  const plots = structuredClone(policy.plots!);
  const hawthorn = plots.entries.find((entry) => entry.id === "wick.plot-green-2")!;
  (hawthorn as Rec).waterObjectId = "wick.can-green-1";
  expect(() => validatePlots(plots, policy.ecology)).toThrow(EnvironmentValidationError);

  // A can an actor carries is no longer the bed's to use, even when it was in place at genesis.
  const carried = await variant(
    '"waterObjectId":"wick.can-green-1"',
    '"waterObjectId":"wick.can-bettany"',
  );
  const run = await execute([until("tick", 200_000n)], carried.source, carried.artifact);
  const moved = (decodeResource(carried.source.resources[POLICY]!, POLICY) as { policy: Rec })
    .policy as unknown as WorldBehaviorPolicy;
  const claim = decideVisitorPlot(moved, run.finalState, a, { kind: "plot-claim", plotId: STILE });
  if (!claim.ok) throw new Error(claim.reason);
  expect(
    decideVisitorPlot(moved, claim.state, a, { kind: "plot-water", plotId: STILE, quantity: 1 }),
  ).toMatchObject({ ok: false, code: "misplaced" });

  // Nor is an actor itself a can, even one holding water in the bed's space.
  const can = fresh.entities.find((entry) => entry.objectId === "wick.can-green-1")!;
  const bettany = fresh.entities.find((entry) => entry.objectId === "wick.bettany")!;
  expect(bettany.needs).toBeDefined();
  const watery = {
    ...fresh,
    entities: fresh.entities.map((entry) =>
      entry === bettany ? { ...entry, spaceId: can.spaceId, resource: can.resource } : entry,
    ),
  } as WorldState;
  const actorCan = structuredClone(policy);
  (actorCan.plots!.entries.find((entry) => entry.id === STILE) as Rec).waterObjectId =
    "wick.bettany";
  expect(
    decideVisitorPlot(actorCan, watery, a, { kind: "plot-water", plotId: STILE, quantity: 1 }),
  ).toMatchObject({ ok: false, code: "misplaced" });
});
