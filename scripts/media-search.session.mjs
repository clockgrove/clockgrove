// test-tier: 0
// test-seconds: 20
// test-claim: A real GroveIndex server indexes only brought items and converges after lost deletions in both directions.
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, onTestFinished } from "vitest";
import { fixture, OWNER_TOKEN, smallPhoto, startDesk } from "../apps/media-desk/test/recorded.ts";
import { mediaDeskSigner, PostgreSqlMediaItems } from "../apps/runtime/src/media-desk.ts";
import { mediaSearchIndex } from "../apps/runtime/src/media-search-index.ts";
import { mediaWorld } from "../apps/runtime/test/media-world.ts";
import { advanceCommand } from "../apps/runtime/test/world-fixture.ts";
import { forkFixtureWorld } from "../apps/runtime/test/world-owner/fork.ts";
import { runNativeWorldOwnerJourney } from "../apps/runtime/test/world-owner/native-harness.ts";
import { broughtObjectId } from "../packages/application/src/index.ts";
import { mediaSearchBatch } from "../packages/persistence/src/index.ts";

const bin = process.env.PATH.split(path.delimiter)
  .map((p) => path.join(p, "gidx"))
  .find(existsSync);
const sdk = pathToFileURL(path.join(path.dirname(realpathSync(bin)), "index.js"));
const { startServer, ScriptedEmbedder, createKey, GroveIndexClient } = await import(
  /* @vite-ignore */ sdk.href
);

async function services() {
  const dir = mkdtempSync(path.join(tmpdir(), "media-index-"));
  const { entry, secret } = createKey({ label: "proof", scope: "write" });
  const requests = [];
  const server = await startServer({
    keys: [entry],
    store: { dir },
    fields: { room: "strings", thing: "string" },
    embedder: new ScriptedEmbedder(),
    port: 0,
    log: ({ event, operation, status }) => {
      if (event === "request") requests.push({ operation, status });
    },
  });
  let closed = false;
  const stop = async () => {
    if (!closed) {
      closed = true;
      await server.close();
    }
  };
  onTestFinished(async () => {
    await stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const client = new GroveIndexClient({ url: server.url, key: secret });
  const free = { maxCostMicrousd: () => 0 };
  const desk = await startDesk("clear", {
    describer: { ...free, describe: async () => ({ text: "A harbour wall.", costMicrousd: 0 }) },
    transcriber: {
      ...free,
      transcribe: async () => ({
        text: "Red lantern. Yellow cat.",
        times: [
          [12, 1000, 2000],
          [24, 6100, 8100],
        ],
        costMicrousd: 0,
      }),
    },
    tellWorld: async () => false,
  });
  onTestFinished(() => desk.close());
  return { desk, server, secret, client, stop, requests };
}

it("reconciles brought things with GroveIndex and withdraws a missing recording", async () => {
  const { desk, server, secret, client } = await services();
  const publicKey = desk.tickets.deskPublicKey;
  const signer = mediaDeskSigner(
    { url: desk.url, worldKey: desk.worldSigningKey, deskKey: publicKey },
    "https://runtime.example.test",
  );
  const principalId = "principal-runtime";
  await runNativeWorldOwnerJourney(
    "fixture+recordings",
    async (owner) => {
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
      const upload = async (kind, body) => {
        const ticket = await signer.intake(
          world,
          principalId,
          kind,
          "invited",
          "file",
          { violence: false, hate: false, words: null },
          randomUUID(),
        );
        const answer = await fetch(desk.url + "/intake", {
          method: "POST",
          headers: { authorization: "Bearer " + ticket },
          body,
        });
        const receipt = await signer.receipt(world, (await answer.json()).receipt, principalId);
        await owner.withSqlClient((c) =>
          new PostgreSqlMediaItems(c).keep(
            {
              tenantId,
              principalId,
              privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
            },
            owner.scope,
            receipt,
            "kept",
          ),
        );
        return receipt.item;
      };
      await submit("join", "visitor.join");
      await submit("north", "visitor.move", { exit: "north" });
      const memo = await upload("sound", fixture("voice-memo.m4a"));
      const photo = await upload("photo", await smallPhoto());
      await submit("bring-memo", "visitor.bring", { item: memo });
      await sweep();
      const id = broughtObjectId(memo);
      expect((await client.list({})).documents.map((d) => d.id)).toEqual([id]);
      await submit("bring-photo", "visitor.bring", { item: photo });
      await sweep();
      const image = broughtObjectId(photo);
      expect((await index.rank({ words: "cat", filter: { ids: [id] }, limit: 10 })).hits).toEqual([
        { objectId: id, time: { startMs: 6100, endMs: 8100 } },
      ]);
      const room = (await client.get({ id: image })).fields.room
        .find((r) => r.startsWith("room:"))
        .slice(5);
      expect(
        (await index.rank({ words: "harbour", filter: { rooms: [room] }, limit: 10 })).hits[0]
          .objectId,
      ).toBe(image);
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
            await index.rank({
              words: "harbour",
              filter: { rooms: [location.slice(5)] },
              limit: 10,
            })
          ).hits[0].objectId,
        ).toBe(image);
      }
      const rooms = locations.filter((r) => r.startsWith("room:")).map((r) => r.slice(5));
      expect(
        (await index.rank({ words: "harbour", filter: { rooms }, limit: 10 })).hits[0].objectId,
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
      expect((await owner.sql("SELECT count(*) FROM clockgrove.media_desk_gone")).trim()).toBe("0");
      await sweep();
      const pass = async () => {
        await owner.sql(
          "UPDATE clockgrove.media_desk_items SET compared_at=now()-interval '61 minutes'",
        );
        await owner.reconcileDispatches();
      };
      await pass();
      expect(
        (
          await owner.sql(
            "SELECT payload->>'mediaId' FROM clockgrove.events WHERE event_type='visitor.withdrawn'",
          )
        ).trim(),
      ).toBe(memo);
      expect(
        (
          await owner.sql(
            "SELECT count(*) FROM clockgrove.media_desk_items WHERE times IS NOT NULL",
          )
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
      const erased = await fetch(desk.url + "/owner/items/" + photo, {
        method: "DELETE",
        headers: { authorization: "Bearer " + OWNER_TOKEN },
      });
      expect(erased.ok).toBe(true);
      await pass();
      await pass();
      await sweep();
      expect(await client.heldDocuments({ ids: [image, id] })).toEqual({ ids: [], queued: [] });
    },
    { mediaDesk: { desk: { url: desk.url, publicKey }, signingKey: desk.worldSigningKey } },
  );
});

for (const search of ["room", "world"]) {
  it(`finds a timed recording through guest MCP with ${search} scope and keeps play available`, async () => {
    const { desk, server, secret, stop, requests } = await services();
    const settings = {
      MEDIA_DESK: JSON.stringify({ url: desk.url, publicKey: desk.tickets.deskPublicKey }),
      MEDIA_DESK_SIGNING_JWK: JSON.stringify(desk.worldSigningKey),
    };
    const bringing = {
      level: "full",
      ...(search === "world" && { search }),
      recording: { becomes: "a tape", needsPlayer: false, perVisitor: 2, worldTotal: 3 },
    };
    await mediaWorld(
      { settings },
      bringing,
      async ({ live, app, withSqlClient }) => {
        const guest = await app();
        const { token } = (await guest.tool("shared_join", {})).value;
        const tool = async (name, args = {}) => {
          const result = await guest.tool(name, { token, ...args });
          expect(result.error, name).toBe(false);
          return result.value;
        };
        const { notice } = await tool("shared_media");
        expect(notice.checkedBy.at(-1).service).toContain("GroveIndex");
        const sent = await tool("shared_media_send", {
          kind: "sound",
          agree: notice.version,
          upload: Buffer.from(fixture("voice-memo.m4a")).toString("base64"),
        });
        expect(sent.upload.state).toBe("passed");
        const { thingId } = (await tool("shared_bring", { item: sent.upload.item })).outcome;
        expect(thingId).toBe(broughtObjectId(sent.upload.item));
        await tool("shared_carry", { act: "drop", thingId });
        const { tenantId, worldId } = live.scope;
        const index = mediaSearchIndex({
          MEDIA_SEARCH: JSON.stringify({ tenantId, worldId, url: server.url }),
          MEDIA_SEARCH_KEY: secret,
        });
        await index.reconcile(withSqlClient);
        const find = () => tool("shared_media_search", { words: "cat" });
        const matched = {
          status: "ok",
          message: "These might match, best matches first.",
          candidates: [
            {
              kind: "recording",
              objectId: thingId,
              spaceId: "beacon.hall",
              time: { startMs: 6100, endMs: 8100 },
            },
          ],
        };
        requests.length = 0;
        const first = await find();
        expect(requests).toContainEqual({ operation: "find", status: 200 });
        expect(first).toEqual(matched);
        await tool("shared_go", { exit: "north" });
        expect(await find()).toEqual(
          search === "world"
            ? matched
            : { status: "ok", message: "Nothing matched. Try adding a detail.", candidates: [] },
        );
        if (search === "world") {
          await stop();
          expect(await find()).toEqual({
            status: "unavailable",
            message: "Media search is unavailable. Try again later.",
          });
          expect((await tool("shared_look")).place).toBeDefined();
        }
      },
      { mediaSearch: { url: server.url, key: secret } },
    );
  });
}
