// test-tier: 1
// test-seconds: 45
// test-claim: A private save survives restart and replay, supports continued undo and unanimous return, and goes with its world.
// test-reason: The guest tools, Worker restart, journal and erasure must share a real private world.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { exportReplayBundle, verifyReplayBundle } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  PostgreSqlJournalRangeSource,
  PostgreSqlSnapshotStore,
  PostgreSqlWorldProvisioningStore,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { type Mine, undoing } from "./private-world-undo-fixture.js";
import { serving } from "./wickerfold-world.js";
import { truthOf, withClient } from "./world-fixture.js";

async function readers(fixture: LocalDatabaseFixture, at: Mine["scope"]) {
  const sql = truthOf(fixture);
  const [partitionId = "", head = ""] = (
    await sql(`SELECT partition_id || ' ' || head_sequence FROM clockgrove.partition_states
      JOIN clockgrove.timeline_partitions USING (tenant_id, timeline_id, partition_id)
      WHERE timeline_id = '${at.timelineId}'`)
  ).split(" ");
  const scope = {
    tenantId: decodeOpaqueId(at.tenantId, "TenantId"),
    worldId: decodeOpaqueId(at.worldId, "WorldId"),
    timelineId: decodeOpaqueId(at.timelineId, "TimelineId"),
    partitionId: decodeOpaqueId(partitionId, "PartitionId"),
  };
  const authorization = {
    tenantId: scope.tenantId,
    principalId: decodeOpaqueId(`system:world:${at.worldId}`, "PrincipalId"),
    privacyCeiling: { version: 1 as const, allowedCategories: ["public_scene" as const] },
  };
  await withClient(fixture.environment, async (client) => {
    const events = new PostgreSqlJournalRangeSource(client, authorization);
    const birth = new PostgreSqlWorldProvisioningStore(client);
    // A bundle leaves out what was taken back, says where, and replays to the same state.
    const { bytes, manifest } = await exportReplayBundle(authorization, scope, {
      snapshots: new PostgreSqlSnapshotStore(client),
      events,
      birth,
    });
    expect(manifest.sections.eventCount).toBeLessThan(Number(head));
    expect(await verifyReplayBundle(bytes, { decodeResource })).toMatchObject({
      finalStateHash: manifest.expected.finalStateHash,
      coveredPartitionSequence: BigInt(head),
    });
  });
}

it("returns to a private save after restart and replay, agrees together and erases the point", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(path.join(tmpdir(), "saved-point-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const pack = path.resolve(import.meta.dirname, "../../../worlds/tallowmere");
  const workerScript = bundleLocalWorker(directory);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    await database.applyMigrations(fixture.tools, fixture.environment);
    const sql = truthOf(fixture);
    const serve = serving(fixture, workerScript, pack, path.join(directory, "games"));
    const mine = await serve("provision", async (world, call) => {
      const { start, go, act } = undoing(world, call, sql);
      const player = await start();
      expect(await go(player, "yard")).toMatchObject({ placeId: "tallowmere.yard" });
      expect(
        (await call("play_undo", { token: player.token, point: "save" })).value.outcome,
      ).toMatchObject({ saved: true });
      await go(player, "square");
      expect(await act(player, "undo-save")).toMatchObject({
        code: "replace-saved-point",
        undoId: expect.any(String),
      });
      return player;
    });
    await serve("resume", async (world, call) => {
      const { go, act, look, undo } = undoing(world, call, sql);
      const back = async () =>
        (await call("play_undo", { token: mine.token, point: "return" })).value.outcome;
      expect(await back()).toMatchObject({ placeId: "tallowmere.yard", undone: { acts: 1 } });
      await readers(fixture, mine.scope);
      await go(mine, "square");
      expect(await back()).toMatchObject({ placeId: "tallowmere.yard" });
      expect(await undo(mine)).toMatchObject({ placeId: "tallowmere.square", undone: { acts: 1 } });
      expect(await back()).toMatchObject({ code: "no-saved-point" });
      const friend = (await call("enter_world", { invitation: mine.invitation })).value;
      await act(mine, "undo-save");
      await go(mine, "yard");
      const stale = await act(mine, "undo-save");
      const replace = await act(mine, "undo-save");
      expect(await act(mine, "undo-replace", { undoId: stale.undoId })).toMatchObject({
        code: "no-such-replacement",
      });
      expect(
        (await call("play_undo", { token: mine.token, answer: "replace", undoId: replace.undoId }))
          .value.outcome,
      ).toMatchObject({
        saved: true,
      });
      await go(mine, "square");
      expect(await act(friend, "undo-return")).toMatchObject({ code: "no-saved-point" });
      const asked = await back();
      expect(asked).toMatchObject({ code: "agreement-needed", waiting: [friend.personaId] });
      expect((await look(friend)).undo).toMatchObject({
        saved: true,
        needsYou: true,
        undoId: asked.undoId,
      });
      expect(await act(friend, "undo-decline", { undoId: asked.undoId })).toMatchObject({
        code: "undo-declined",
      });
      const { undoId } = await back();
      expect(await act(friend, "undo-agree", { undoId })).toMatchObject({ undone: { acts: 1 } });
      expect(await go(mine, "square")).toMatchObject({
        placeId: "tallowmere.square",
        status: "committed",
      });
      expect((await call("play_leave", { token: friend.token })).value.outcome).toMatchObject({
        status: "committed",
      });
      expect(await back()).toMatchObject({ code: "agreement-needed", waiting: [friend.personaId] });
      const later = await act(mine, "undo-save");
      expect(await act(mine, "undo-replace", { undoId: later.undoId })).toMatchObject({
        saved: true,
      });
      await go(mine, "yard");
      expect(await back()).toMatchObject({ placeId: "tallowmere.square", undone: { acts: 1 } });
    });
    const { tenantId, worldId } = mine.scope;
    const saves = () =>
      sql(`SELECT count(*) FROM clockgrove.undo_points WHERE world_id='${worldId}' AND saved`);
    expect(await saves()).toBe("1");
    await sql(`BEGIN;
 SET LOCAL ROLE clockgrove_migrator;
 UPDATE clockgrove_birth.kept_worlds SET expiring=true WHERE tenant_id='${tenantId}' AND world_id='${worldId}';
 SELECT clockgrove.delete_kept_worlds('${tenantId}',ARRAY['${worldId}']);
 COMMIT`);
    expect(await saves()).toBe("0");
  });
}, 60_000);
