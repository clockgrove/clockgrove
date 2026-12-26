// test-tier: 0
// test-seconds: 15
// test-claim: A hundred harvests share one player's resident work turns while talk and reads proceed.
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeCanonicalNode } from "@clockgrove/application";
import { previewSeedProjection } from "@clockgrove/simulator";
import { expect, it } from "vitest";
import { loadPack } from "../../../packages/simulator/test/conformance/pack-source.js";
import { sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { STILE, wickerfold } from "./wickerfold-world.js";
import { advanceCommand } from "./world-fixture.js";
import { configureAutonomousOwner } from "./world-owner/autonomous-parity.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("paces a hundred simultaneous harvests at the resident turn without holding look or say", async ({
  onTestFinished,
}) => {
  const pack = await mkdtemp(join(tmpdir(), "harvest-"));
  onTestFinished(() => rm(pack, { recursive: true, force: true }));
  await cp(wickerfold, pack, { recursive: true });
  const path = join(pack, "manifest.json");
  const manifest = JSON.parse(await readFile(path, "utf8"));
  // One hundred ripe portions at birth. A short working turn keeps the journey within a day.
  for (const [list, file] of [
    ["archetypes", "archetypes/quickcress.json"],
    ["policies", "policies/behavior.json"],
  ] as const) {
    const name = join(pack, "resources", file);
    const resource = JSON.parse(await readFile(name, "utf8"));
    if (list === "archetypes") resource.components["clockgrove.resource"].state.quantity = 100;
    else resource.policy.utility.work.turnMs.$bigint = "20";
    const bytes = Buffer.from(JSON.stringify(resource));
    await writeFile(name, bytes);
    manifest[list].find((item: { path: string }) => item.path === file).sha256 =
      await sha256Hex(bytes);
  }
  await writeFile(path, JSON.stringify(manifest));
  const preview = await previewSeedProjection((await loadPack(pack)).source, { sha256: sha256Hex });
  if (!preview.ok) throw new Error(JSON.stringify(preview.error));
  manifest.expectedSeedProjectionHash = preview.value.actual;
  await writeFile(path, JSON.stringify(manifest));
  await runNativeWorldOwnerJourney(pack, async (owner) => {
    const send = async (key: string, type: string, fields = {}) => {
      const response = await owner.submit({
        ...advanceCommand(owner.world, key, 0n, null),
        type,
        payload: { schemaVersion: 1, ...fields },
      });
      if (response.status !== 200) throw new Error(key + " " + JSON.stringify(response.body));
      const { value } = decodeCanonicalNode(response.body) as {
        value: { status: string; simulationTime: string; nextFreeAt: string };
      };
      expect(value).toMatchObject({ status: "committed" });
      return value;
    };
    const plot = (key: string, kind: string, fields = {}) =>
      send(key, "visitor.commons", { action: { kind, plotId: STILE, ...fields } });
    await send("join", "visitor.join");
    await plot("claim", "plot-claim");
    await configureAutonomousOwner(owner, BigInt(Date.now()), 4, false);
    await send("start", "ResumeWorld");
    const harvests = Array.from({ length: 100 }, (_, i) =>
      plot("pick-" + i, "plot-harvest", { quantity: 1 }),
    );
    const all = Promise.all(harvests);
    const first = await Promise.race(harvests);
    expect(BigInt(first.nextFreeAt) - BigInt(first.simulationTime)).toBe(20n);
    expect(
      (await owner.request("/v1/runtime/visitors/look", { version: 1, ...owner.scope })).status,
    ).toBe(200);
    expect(await send("words", "visitor.say", { text: "Lovely day." })).toMatchObject({
      simulationTime: first.simulationTime,
      nextFreeAt: first.nextFreeAt,
    });
    expect(
      await owner.sql(
        "SELECT count(*) FROM clockgrove.events WHERE event_type='visitor.commons' AND command_id LIKE 'pick-%'",
      ),
    ).toBe("1");
    await configureAutonomousOwner(owner, undefined, 4, false);
    const results = (await all).sort((a, b) => Number(a.simulationTime) - Number(b.simulationTime));
    for (const [i, answer] of results.entries()) {
      expect(BigInt(answer.nextFreeAt) - BigInt(answer.simulationTime)).toBe(20n);
      if (i)
        expect(BigInt(answer.simulationTime)).toBeGreaterThanOrEqual(
          BigInt(results[i - 1]!.nextFreeAt),
        );
    }
    expect(
      await owner.sql(
        "SELECT count(*) FROM clockgrove.events WHERE event_type='visitor.commons' AND command_id LIKE 'pick-%'",
      ),
    ).toBe("100");
  });
});
