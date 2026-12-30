import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { loopbackTransport, type SceneProjection, SceneProjectionClient } from "@clockgrove/client";
import { buildWorldPack } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { parseReference } from "../cli/reference.js";
import { createSimulatorPackPorts, seedGenesis } from "../src/genesis.js";
import { createInMemoryWorldHost } from "../src/host.js";
import { runScenario } from "../src/scenario/index.js";
import { loadPack, REPO_ROOT } from "./conformance/pack-source.js";

const ports = {
  sha256: async (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex"),
};

type ManifestEntry = {
  id: string;
  scenario?: string;
  packs?: string[];
};
type Plan = { name: string; steps: unknown[] };
type Document = { steps: unknown[]; variants?: Plan[] };

const freeze = JSON.parse(await readFile(join(REPO_ROOT, "tests/ci/wave8-entry.json"), "utf8")) as {
  scenarios: ManifestEntry[];
};

for (const entry of freeze.scenarios) {
  // The non-raccoon row freezes whole packs rather than individual scenario paths.
  const directories = entry.scenario ? [dirname(dirname(entry.scenario))] : entry.packs!;
  for (const directory of directories) {
    const pack = await loadPack(join(REPO_ROOT, directory));
    const scenarios = entry.scenario
      ? pack.scenarios.filter((file) => file.name === basename(entry.scenario!, ".json"))
      : pack.scenarios;
    if (scenarios.length === 0) throw new Error(`freeze entry ${entry.id} has no scenarios`);
    for (const file of scenarios) {
      it(`${entry.id}: ${directory}/${file.name} matches simulator hashes through host and loopback`, async () => {
        const built = await buildWorldPack(pack.source, createSimulatorPackPorts(ports));
        if (!built.ok) throw new Error(`pack build refused: ${built.error.code}`);
        const artifact = built.value.artifact;
        const source = pack.source;
        const scenario = file.document as Document;
        const seeded = await seedGenesis({ artifact, source }, ports);
        if (!seeded.ok) throw new Error(`genesis refused: ${seeded.error.code}`);
        const expected = await runScenario({ artifact, source, scenario }, ports);
        if (!expected.ok) throw new Error(`scenario refused: ${expected.error.code}`);
        const golden = pack.goldens.find((candidate) => candidate.name === file.name);
        if (!golden) throw new Error(`missing frozen golden: ${file.name}`);
        const reference = parseReference(golden.bytes);
        if (!reference) throw new Error(`invalid frozen golden: ${file.name}`);
        const plans = [{ name: "main", steps: scenario.steps }, ...(scenario.variants ?? [])];
        expect(expected.value.bundle.runs.map((run) => run.name)).toEqual(
          plans.map((plan) => plan.name),
        );
        for (const plan of plans) {
          const oracle = expected.value.bundle.runs.find((run) => run.name === plan.name)!;
          expect(oracle.finalStateHash).toBe(
            reference.runs.find((run) => run.name === plan.name)!.finalStateHash,
          );
          const host = await createInMemoryWorldHost(
            { artifact, source, genesis: seeded.value.bundle, scenario, run: plan.name },
            ports,
          );
          const initial = await host.snapshot();
          const scope = {
            tenantId: initial.state.tenantId,
            worldId: initial.state.worldId,
            timelineId: initial.state.timelineId,
            spaceId: initial.state.entities[0]!.spaceId,
          };
          let projection: SceneProjection | undefined;
          let status = "";
          const client = new SceneProjectionClient(
            scope,
            () => loopbackTransport(host, scope),
            (next, _scene, value) => {
              status = next;
              projection = value;
            },
          );
          try {
            await client.connect();
            await expect.poll(() => status).toBe("ready");
            for (const step of plan.steps) {
              await host.step(step);
              const snapshot = await host.snapshot();
              await expect.poll(() => projection?.revision).toBe(snapshot.state.revision);
              expect(projection!.simulationTime).toBe(snapshot.state.simulationTime);
              expect(status).toBe("ready");
            }
            const final = await host.snapshot();
            expect(final.stateHash).toBe(oracle.finalStateHash);
            const result = await host.finish();
            expect(result.finalStateHash).toBe(oracle.finalStateHash);
            expect(projection!.revision).toBe(result.finalState.revision);
            expect(projection!.simulationTime).toBe(result.finalState.simulationTime);
            expect(status).toBe("ready");
          } finally {
            client.disconnect();
          }
        }
      }, 240000); // Existing per-scenario conformance deadline; long horizons belong to tier 2.
    }
  }
}
