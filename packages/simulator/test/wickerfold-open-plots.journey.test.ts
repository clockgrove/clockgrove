import { join } from "node:path";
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
import { loadPack, REPO_ROOT } from "./conformance/pack-source.js";

// Wickerfold's open plots on the green, apart from wickerfold.journey.test.ts to keep each file
// within its per-file time budget.
type Rec = Record<string, unknown>;
const ports = { sha256: async (bytes: Uint8Array) => sha256Hex(bytes) };
const pack = await loadPack(join(REPO_ROOT, "worlds/wickerfold"));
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

it("lets a visitor plant a spent open plot again, and keeps each plot's can and basket its own and in place", async () => {
  const STILE = "wick.plot-green-1";
  const a = { personaId: "persona.a", spaceId: "wick.village" };
  const plant = { kind: "plot-plant", plotId: STILE } as const;
  const claimed = (state: WorldState) => {
    const claim = decideVisitorPlot(policy, state, a, { kind: "plot-claim", plotId: STILE });
    if (!claim.ok) throw new Error(claim.reason);
    return claim.state;
  };
  const crop = (state: WorldState) =>
    state.ecology!.plants.find((entry) => entry.objectId === "wick.crop-green-1")!;

  // A crop still to yield is not planted over; only the holder plants.
  const fresh = claimed((await execute([until("tick", 200_000n)])).finalState);
  expect(decideVisitorPlot(policy, fresh, a, plant)).toMatchObject({ ok: false, code: "growing" });
  expect(decideVisitorPlot(policy, fresh, { ...a, personaId: "persona.b" }, plant)).toMatchObject({
    ok: false,
    code: "not-holder",
  });

  // Left alone, the rain grows the bed and it has spoiled by day 12; its holder plants it again
  // from the first stage.
  const later = (await execute([until("spoiled", 12n * 86_400_000n)])).finalState;
  expect(crop(later).stage).toBe(3);
  const spent = claimed(later);
  const planted = decideVisitorPlot(policy, spent, a, plant);
  if (!planted.ok) throw new Error(planted.reason);
  expect(planted.fact).toMatchObject({ action: "plot-plant", plantId: "wick.crop-green-1" });
  expect(crop(planted.state)).toMatchObject({ stage: 0, growingMs: 0n });
  expect(applyVisitorPlotFact(spent, planted.fact)).toEqual(planted.state);
  expect(decideVisitorPlot(policy, planted.state, a, plant)).toMatchObject({
    ok: false,
    code: "growing",
  });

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
