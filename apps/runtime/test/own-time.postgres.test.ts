// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 26
// test-claim: A hundred harvests share one player's resident work turns while talk and reads proceed.
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { previewSeedProjection } from "@clockgrove/simulator";
import { expect, it } from "vitest";
import {
  decodeVisitorCommandResult,
  decodeVisitorReceipt,
  type VisitorReceipt,
} from "../../../packages/client/src/index.js";
import { loadPack } from "../../../packages/simulator/test/conformance/pack-source.js";
import { sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { STILE, wickerfold } from "./wickerfold-world.js";
import { advanceCommand } from "./world-fixture.js";
import { configureAutonomousOwner } from "./world-owner/autonomous-parity.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

it("paces a hundred simultaneous harvests at the resident turn without holding look or say", async ({
  onTestFinished,
}) => {
  if (!isNativeWorldOwnerChild()) {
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
    const preview = await previewSeedProjection((await loadPack(pack)).source, {
      sha256: sha256Hex,
    });
    if (!preview.ok) throw new Error(JSON.stringify(preview.error));
    manifest.expectedSeedProjectionHash = preview.value.actual;
    await writeFile(path, JSON.stringify(manifest));
    // A database identity lookup per simultaneous sign-in, plus the usual 16 owner connections.
    return runNativeWorldOwnerProcess("apps/runtime/test/own-time.postgres.test.ts", pack, {
      connections: 100 + 16,
    });
  }
  await withNativeWorldOwner(async (owner) => {
    const command = async (key: string, type: string, fields = {}) => {
      const response = await owner.submit({
        ...advanceCommand(owner.world, key, 0n, null),
        type,
        payload: { schemaVersion: 1, ...fields },
      });
      if (response.status !== 200 && response.status !== 202)
        throw new Error(key + " " + JSON.stringify(response.body));
      return response.body;
    };
    const send = async (key: string, type: string, fields = {}) =>
      decodeVisitorReceipt(await command(key, type, fields));
    const plot = (key: string, kind: string, fields = {}) =>
      send(key, "visitor.commons", { action: { kind, plotId: STILE, ...fields } });
    await send("join", "visitor.join");
    await plot("claim", "plot-claim");
    await configureAutonomousOwner(owner, BigInt(Date.now()), 4, false);
    await command("start", "ResumeWorld");
    const pick = async (key: string) =>
      decodeVisitorCommandResult(
        await command(key, "visitor.commons", {
          action: { kind: "plot-harvest", plotId: STILE, quantity: 1 },
        }),
      );
    const done = (answer: Awaited<ReturnType<typeof pick>>) => {
      if (answer.status !== "committed") throw new Error(answer.status);
      return answer;
    };
    const harvests = Array.from({ length: 100 }, (_, i) => pick("pick-" + i));
    const whileBusy = async () => {
      const first = await Promise.any(harvests.map(async (answer) => done(await answer)));
      expect(await pick(first.commandId)).toEqual(first);
      expect(BigInt(first.nextFreeAt!) - BigInt(first.simulationTime)).toBe(20n);
      expect(
        (await owner.request("/v1/runtime/visitors/state", { version: 1, ...owner.scope })).status,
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
    };
    await Promise.all([Promise.all(harvests), whileBusy()]);
    const results: VisitorReceipt[] = [];
    // Asked again under its own id, a harvest that waited says when it was done.
    for (let i = 0; i < 100; ) {
      const answer = await pick("pick-" + i);
      if (answer.status === "committed") i = results.push(answer);
      else await new Promise((resolve) => setTimeout(resolve, 50));
    }
    results.sort((a, b) => Number(a.simulationTime) - Number(b.simulationTime));
    for (const [i, answer] of results.entries()) {
      expect(BigInt(answer.nextFreeAt!) - BigInt(answer.simulationTime)).toBe(20n);
      if (i)
        expect(BigInt(answer.simulationTime)).toBeGreaterThanOrEqual(
          BigInt(results[i - 1]!.nextFreeAt!),
        );
    }
    expect(
      await owner.sql(
        "SELECT count(*) FROM clockgrove.events WHERE event_type='visitor.commons' AND command_id LIKE 'pick-%'",
      ),
    ).toBe("100");
  });
});
