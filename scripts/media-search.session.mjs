// test-tier: 1
// test-seconds: 20
// test-claim: A real GroveIndex server searches brought items with hundreds of quoted phrases and converges after lost deletions in both directions.

import { expect, it } from "vitest";
import { mediaSearchIndex } from "../apps/runtime/src/media-search-index.ts";
import { playerMediaStore } from "../apps/runtime/src/player-media-store.ts";
import { passFile } from "../apps/runtime/test/player-media-stand-in.ts";
import { advanceCommand } from "../apps/runtime/test/world-fixture.ts";
import { forkFixtureWorld } from "../apps/runtime/test/world-owner/fork.ts";
import { runNativeWorldOwnerJourney } from "../apps/runtime/test/world-owner/native-harness.ts";
import { broughtObjectId } from "../packages/application/src/index.ts";
import { mediaSearchBatch } from "../packages/persistence/src/index.ts";

import { services } from "./media-search-services.mjs";

it("reconciles brought things with GroveIndex and withdraws a missing recording", async () => {
  const { uploads, server, secret, client } = await services();
  const principalId = "principal-runtime";
  await runNativeWorldOwnerJourney("fixture+recordings", async (owner) => {
    const { tenantId, worldId } = owner.scope;
    const world = { tenantId, worldId };
    const index = mediaSearchIndex({
      MEDIA_SEARCH: JSON.stringify({ ...world, url: server.url }),
      MEDIA_SEARCH_KEY: secret,
    });
    const sweep = () => index.reconcile((op) => owner.withSqlClient(op));
    const submit = async (key, type, fields = {}, revision = null) => {
      const result = await owner.submit({
        ...advanceCommand(owner.world, key, 0n, revision),
        type,
        payload: { schemaVersion: 1, ...fields },
      });
      expect(result.status, JSON.stringify(result.body)).toBe(200);
    };
    const upload = (kind) =>
      passFile(
        uploads,
        owner.withSqlClient,
        owner.scope,
        {
          tenantId,
          principalId,
          privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
        },
        kind,
        "file",
        Buffer.from(kind),
      );
    const queue = (item) => playerMediaStore(owner.withSqlClient, world, 0).queue(item);
    await submit("join", "visitor.join");
    await submit("north", "visitor.move", { exit: "north" });
    const memo = await upload("sound");
    uploads.state.times = undefined;
    const photo = await upload("photo");
    await submit("bring-memo", "visitor.bring", { item: memo });
    await sweep();
    const id = broughtObjectId(memo);
    expect((await client.list({})).documents.map((d) => d.id)).toEqual([id]);
    expect(
      (await index.rankIn(worldId)({ words: "lantern", filter: { ids: [id] }, limit: 10 })).hits,
    ).toEqual([{ objectId: id, time: { startMs: 800, endMs: 1760 } }]);
    await submit("bring-photo", "visitor.bring", { item: photo });
    await sweep();
    const image = broughtObjectId(photo);
    expect(
      (await index.rankIn(worldId)({ words: "cat", filter: { ids: [id] }, limit: 10 })).hits,
    ).toEqual([{ objectId: id, time: { startMs: 7920, endMs: 8400 } }]);
    const room = (await client.get({ id: image })).fields.room
      .find((r) => r.startsWith("room:"))
      .slice(5);
    expect(
      (await index.rankIn(worldId)({ words: "harbour", filter: { rooms: [room] }, limit: 10 }))
        .hits[0].objectId,
    ).toBe(image);
    // 300 quoted phrases fit the server's default 500-word limit when 100 contain two words.
    const words = Array(100).fill('"harbour" "wall" "harbour wall"').join(" ");
    expect(
      (await index.rankIn(worldId)({ words, filter: { ids: [image] }, limit: 10 })).hits,
    ).toEqual([{ objectId: image }]);
    const revision = await owner.sql(
      `SELECT revision FROM clockgrove.partition_states WHERE space_id='${owner.scope.spaceId}'`,
    );
    await owner.sql(`UPDATE clockgrove.world_memberships SET grants=grants || ARRAY['runtime:world-author','runtime:world-operate'],
      privacy_ceiling=jsonb_set(privacy_ceiling,'{allowedCategories}',privacy_ceiling->'allowedCategories' || '["private_cognition"]'::jsonb)
      WHERE principal_id='principal-runtime'`);
    const { branchTimelineId: timelineId } = await forkFixtureWorld(owner, "media-branch");
    // Seed the fork's materialized projection at the cut. The live move below
    // must update one membership without losing the inherited location.
    for (const table of ["timeline_partitions", "partition_states", "partition_state_rows"]) {
      await owner.sql(`INSERT INTO clockgrove.${table}
          SELECT (jsonb_populate_record(r, jsonb_build_object('timeline_id','${timelineId}'))).*
          FROM clockgrove.${table} r WHERE timeline_id='${owner.scope.timelineId}'`);
    }
    await submit("south", "visitor.move", { exit: "south" }, BigInt(revision));
    await sweep();
    const locations = (await client.get({ id: image })).fields.room;
    expect(locations).toHaveLength(3);
    expect(locations).toContain(`room:${room}`);
    for (const location of locations.filter((r) => r.startsWith("room:"))) {
      expect(
        (
          await index.rankIn(worldId)({
            words: "harbour",
            filter: { rooms: [location.slice(5)] },
            limit: 10,
          })
        ).hits[0].objectId,
      ).toBe(image);
    }
    const rooms = locations.filter((r) => r.startsWith("room:")).map((r) => r.slice(5));
    expect(
      (await index.rankIn(worldId)({ words: "harbour", filter: { rooms }, limit: 10 })).hits[0]
        .objectId,
    ).toBe(image);
    // A restore since publication invalidates the previous evidence of holding it.
    await owner.sql(
      `UPDATE clockgrove.media_search_items SET restore_id='previous' WHERE thing='${image}'`,
    );
    await client.remove(image);
    await sweep();
    expect((await client.heldDocuments({ ids: [image] })).ids).toEqual([image]);
    await client.remove(id);
    await sweep();
    expect((await owner.sql("SELECT count(*) FROM clockgrove.media_gone")).trim()).toBe("0");
    await sweep();
    expect(await queue(memo)).toBe(true);
    await owner.reconcileDispatches();
    expect(
      (
        await owner.sql(
          "SELECT payload->>'mediaId' FROM clockgrove.events WHERE event_type='visitor.withdrawn'",
        )
      ).trim(),
    ).toBe(memo);
    expect(
      (
        await owner.sql("SELECT count(*) FROM clockgrove.media_items WHERE times IS NOT NULL")
      ).trim(),
    ).toBe("0");
    // The older photo must not delay erasure of the just-checked memo.
    await owner.sql(
      `UPDATE clockgrove.media_search_items SET checked_at=now()-interval '1 day' WHERE thing='${image}'`,
    );
    const batch = mediaSearchBatch(tenantId, worldId);
    await owner.withSqlClient(async (client) => {
      const [first] = await batch.due(client, 1);
      expect(first).toMatchObject({ thing: id, missing: false, words: null });
      await batch.checked(client, first, "pending", null);
    });
    expect(await queue(photo)).toBe(true);
    await owner.reconcileDispatches();
    await sweep();
    expect(await client.heldDocuments({ ids: [image, id] })).toEqual({ ids: [], queued: [] });
  });
});
