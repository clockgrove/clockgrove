// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 5
// test-claim: A world reserves before painting, keeps the command frame private and charges lost work once.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { worldMediaStore } from "../src/world-media-store.js";
import { startPrivateWorld } from "./private-world-fixture.js";
import { withClient } from "./world-fixture.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

function paint(limitMicrousd: number) {
  const factory = new URL("../../media-factory/", import.meta.url);
  const answer = JSON.parse(
    readFileSync(new URL("../media-factory/test/fixtures/painting/answers.json", factory), "utf8"),
  ).cave[0];
  const making = {
    painter: { model: "openai/gpt-image-2.6-sunburst", maxMicrousd: 80000 },
    reader: { maxMicrousd: 26000 },
    sound: { model: "elevenlabs/eleven-text-to-sound-v3", maxMicrousd: 20000 },
    speech: { maxMicrousd: 5000 },
    check: { maxMicrousd: 20000 },
  };
  const frame = execFileSync(
    process.execPath,
    [fileURLToPath(new URL("clockgrove-media", factory)), "paint"],
    {
      env: {
        NODE_OPTIONS: "--import=" + new URL("test/preload.mjs", factory).href,
        RECORDING: "clear",
        AI_GATEWAY_API_KEY: randomUUID(),
      },
      input: JSON.stringify({ answer, making, limitMicrousd }) + "\n",
      maxBuffer: 32 * 1024 * 1024,
    },
  );
  const header = JSON.parse(frame.subarray(0, frame.indexOf(10)).toString());
  expect(header).toMatchObject({ painted: true, spentMicrousd: 44000 });
  return { frame, spentMicrousd: header.spentMicrousd };
}

it("serializes world spending and only releases the current holder's painting", async () => {
  await runNativeWorldOwnerJourney("fixture/reference", async (owner) => {
    const store = (cap: number) =>
      worldMediaStore((run) => withClient(owner.fixture.environment, run), owner.scope, cap);
    const charged = () =>
      owner.sql("SELECT charged_microusd FROM clockgrove.rerun_budgets WHERE purpose='media'");
    const request = {
      holder: "alice",
      medium: "picture",
      moment: "cave",
      automatic: false,
      limitMicrousd: 100000,
      allowed: async () => true,
    } as const;
    const other = { ...request, holder: "bob" };
    const run = async (limit: number) => {
      expect(await charged()).toBe("100000");
      return paint(limit);
    };
    const [a, b] = await Promise.all([store(120000)(request, run), store(120000)(other, run)]);
    expect([a.status, b.status].sort()).toEqual(["made", "spent"]);
    const winner = a.status === "made" ? request : other;
    const original = a.status === "made" ? a : b;
    if (original.status !== "made") throw new Error("No painting");
    expect(await charged()).toBe("44000");
    let calls = 0;
    const lost = async () => {
      calls++;
      throw new Error("cut off");
    };
    expect(await store(0)(winner, lost)).toEqual({ status: "kept", frame: original.frame });
    expect(await store(0)(winner === request ? other : request, lost)).toEqual({ status: "spent" });
    expect(await store(0)({ ...winner, allowed: async () => false }, lost)).toEqual({
      status: "refused",
    });
    const next = { ...winner, moment: "hall", automatic: true };
    const failure = { status: "failed", cause: "failed" };
    expect(await store(500000)(next, lost)).toEqual(failure);
    expect(await store(500000)(next, lost)).toEqual(failure);
    expect(calls).toBe(1);
    expect(await charged()).toBe("144000");
    const current = store(500000);
    const older = await current({ ...winner, moment: "gate" }, async () => {
      expect(await current(winner, lost)).toEqual({ status: "kept", frame: original.frame });
      return { frame: original.frame, spentMicrousd: 7000 };
    });
    expect(older.status).toBe("superseded");
    expect(await store(0)({ ...winner, moment: "gate" }, lost)).toEqual({ status: "spent" });
    expect(await charged()).toBe("151000");
    let permitted = true;
    const revisit = {
      ...winner,
      moment: "garden",
      automatic: true,
      allowed: async () => permitted,
    };
    const revoked = await current(revisit, async () => {
      expect(await current(revisit, lost)).toEqual({ status: "attempted" });
      permitted = false;
      return { frame: original.frame, spentMicrousd: 3000 };
    });
    expect(revoked).toEqual({ status: "refused" });
    expect(await charged()).toBe("154000");
    expect(await owner.sql("SELECT spent FROM clockgrove.world_media WHERE moment='hall'")).toBe(
      "100000",
    );
    expect(calls).toBe(1);
    for (const cause of ["budget", "not-configured"] as const) {
      const radio = { ...next, medium: "sound" as const, moment: cause };
      const denied = await current(radio, async () => ({
        spentMicrousd: 0,
        ...(cause === "budget" ? { rejection: cause } : { cause }),
      }));
      expect(denied).toEqual({ status: "failed", cause });
      expect(await current({ ...radio, collect: true }, lost)).toEqual(denied);
      expect(
        await current(radio, async () => ({ frame: original.frame, spentMicrousd: 0 })),
      ).toEqual({
        status: "made",
        frame: original.frame,
      });
    }
    const { scope } = await startPrivateWorld(owner);
    const privateStore = worldMediaStore(
      (run) => withClient(owner.fixture.environment, run),
      scope,
      200000,
    );
    expect(await privateStore(winner, lost)).toEqual({ status: "spent" });
    expect(
      await privateStore({ ...winner, limitMicrousd: 40000 }, async () => ({
        frame: original.frame,
        spentMicrousd: 1000,
      })),
    ).toMatchObject({ status: "made" });
    await owner.sql(`BEGIN;
      SET LOCAL ROLE clockgrove_migrator;
      UPDATE clockgrove_birth.kept_worlds SET expiring=true
      WHERE tenant_id='${scope.tenantId}' AND world_id='${scope.worldId}';
      SELECT clockgrove.delete_kept_worlds('${scope.tenantId}',ARRAY['${scope.worldId}']);
      COMMIT`);
    expect(
      await owner.sql(
        `SELECT count(*) FROM clockgrove.world_media WHERE world_id='${scope.worldId}'`,
      ),
    ).toBe("0");
    expect(await charged()).toBe("155000");
  });
});
