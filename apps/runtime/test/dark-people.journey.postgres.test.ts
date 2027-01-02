// test-tier: 1
// test-seconds: 17
// test-claim: A silent player is absent from a dark roster, ownership and leadership until heard. Recognition survives a restart with a bucket snapshot. A failed replay keeps the rejoin ID.
// test-reason: Private leadership and visitor memory meet at the running world's look route.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join as pathJoin } from "node:path";
import { createPartitionSnapshot } from "@clockgrove/application";
import { decodeOpaqueId, decodePrivacyCeiling } from "@clockgrove/contracts";
import {
  PostgreSqlArtifactStore,
  PostgreSqlSnapshotStore,
  type R2BucketLike,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { adminSql } from "./admin-sql.js";
import { startWorld } from "./guest-shared-world.js";

it("names only introduced players in a dark look", async ({ onTestFinished }) => {
  const words = "Whisper to Ada that I heard her.";
  const desk = "beacon.desk";
  const work = await mkdtemp(pathJoin(tmpdir(), "dark-people-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const script = bundleLocalWorker(work);
  await withDisposableDatabase(async (db: LocalDatabaseFixture) => {
    let bucket!: R2BucketLike;
    const first = await startWorld(work, script, true, undefined, {
      database: {
        fixture: db,
        mode: "provision",
        onArtifactBucket: (value) => {
          bucket = value;
        },
      },
      time: "either",
      refereeScript: { [words]: { kind: "act", act: { kind: "whisper", to: "*" } } },
      policy: ({ spaces, entities }) => ({
        maximumPlayers: 4,
        spaces: spaces.map((room) => ({ ...room, dark: true })),
        entities: entities.map((item) =>
          item.id === desk ? { ...item, discoverBy: "touch" } : item,
        ),
      }),
    });
    const { fixture, world } = first;
    let running = first;
    try {
      const play = async (tool: string, args: Record<string, unknown>) => {
        const { error, text, value } = await running.call(tool, args);
        expect(error, text).toBe(false);
        return value;
      };
      const town = await play("play_join", {});
      const ada = await play("play_start", {
        token: town.token,
        name: "Ada",
        time: "play",
        key: "ours",
      });
      const act = async (token: string, action: object) => {
        const result = await play("play_act", { token, action });
        expect(result.outcome, JSON.stringify(result.outcome)).toMatchObject({
          status: "committed",
        });
        return result;
      };
      const touched = await act(ada.token, { kind: "touch" });
      const handle = touched.look.things.find((one: { name: string }) => one.name === "Desk").id;
      await act(ada.token, { kind: "own-claim", objectId: handle });
      const join = (name: string) => play("play_join", { invitation: ada.invitation, name });
      // Bo arrives after a snapshot. The listed fold can start here even on a cold worker.
      const sql = (query: string) => adminSql(fixture!.environment, query);
      const [tenant, id, timeline, partition] = (
        await sql(`SELECT tenant_id,world_id,timeline_id,partition_id
    FROM clockgrove.partition_states WHERE world_id = '${ada.world.worldId}' LIMIT 1`)
      ).split("|");
      const tenantId = decodeOpaqueId(tenant, "TenantId");
      await createPartitionSnapshot(
        {
          tenantId,
          principalId: decodeOpaqueId(world.owner.principalId, "PrincipalId"),
          privacyCeiling: decodePrivacyCeiling({ version: 1, allowedCategories: ["public_scene"] }),
        },
        {
          tenantId,
          worldId: decodeOpaqueId(id, "WorldId"),
          timelineId: decodeOpaqueId(timeline, "TimelineId"),
          partitionId: decodeOpaqueId(partition, "PartitionId"),
        },
        {
          snapshots: new PostgreSqlSnapshotStore(fixture!.runtime),
          artifacts: new PostgreSqlArtifactStore(fixture!.runtime, { bucket, inlineLimitBytes: 0 }),
        },
      );
      const bo = await join("Bo");
      await join("Cy");
      await act(bo.token, { kind: "touch" });
      const look = async () => (await play("play_look", { token: bo.token })).look;
      const before = await look();
      const listed = async () => (await play("play_worlds", { token: bo.token })).worlds[0].people;
      expect(await listed()).toEqual([]);
      expect(before.people ?? []).toEqual([]);
      expect(before.leader).toBeUndefined();
      expect(before.owners).toMatchObject([{ id: handle, whose: "Someone" }]);
      expect(JSON.stringify(before)).not.toContain("Ada");
      await act(ada.token, { kind: "say", text: "Over here." });
      const leader = { id: ada.personaId, name: "Ada" };
      expect(await listed()).toEqual(["Ada"]);
      for (const view of [await look(), await look()]) {
        expect(view.people).toEqual([{ ...leader, kind: "visitor" }]);
        expect(view.owners).toMatchObject([{ id: handle, whose: "Ada" }]);
        expect(view.leader).toEqual(leader);
      }
      await act(ada.token, { kind: "say", text: "Still here." });
      const whispered = await play("play_act", { token: bo.token, words });
      expect(whispered.outcome, JSON.stringify(whispered.outcome)).toMatchObject({
        status: "committed",
        ruling: { act: { kind: "whisper", to: ada.personaId } },
      });
      // A fresh isolate has no remembered introductions and only a bucket checkpoint.
      await first.close();
      running = await startWorld(work, script, true, pathJoin(work, "lighthouse"), {
        database: { fixture: db, mode: "resume" },
      });
      expect(await listed()).toEqual(["Ada"]);
      // Failure to read an uncached tail leaves the rejoin choice intact.
      await act(ada.token, { kind: "say", text: "Again." });
      await sql("REVOKE EXECUTE ON FUNCTION clockgrove.look_replay FROM clockgrove_runtime");
      const { worlds } = await play("play_worlds", { token: bo.token });
      expect(worlds).toMatchObject([{ worldId: id, people: null }]);
    } finally {
      await running.close();
    }
  });
});
