import { encodePartitionState, executeWorldCommand } from "@clockgrove/application";
import {
  decodeEventBytes,
  decodeFlashback,
  decodeOpaqueId,
  decodeRecordedWhy,
  decodeWorldAwaySummary,
} from "@clockgrove/contracts";
import {
  PostgreSqlArtifactStore,
  PostgreSqlJournal,
  PostgreSqlWorldCommandJournal,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import {
  fixtureDraft,
  fixtureRequest,
} from "../../../packages/application/test/journal-request-fixture.js";
import { WorldClient } from "../../../packages/client/src/world-client.js";
import { insertInitialSchedules } from "../../../packages/persistence/src/postgres-schedules.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import * as database from "../../../scripts/database/lib.mjs";
import { PostgreSqlFlashbackReader } from "../src/flashback.js";
import { PostgreSqlCausalInspector } from "../src/inspector.js";
import { PostgreSqlAwaySummaryReader } from "../src/observation.js";
import { RuntimeWorker } from "../src/worker.js";
import { livingHallAuthentication } from "./living-hall-fixture.js";
import {
  advanceCommand,
  commandRequest,
  type DatabaseFixture,
  kernelModel,
  provisionTestWorld,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

database.needsOwnDatabaseServer("summary visibility depends on the cluster-wide snapshot xmin");

it("returns an authorized deterministic interval, traverses its exact citations and advances only the caller", async () => {
  await database.withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await database.applyMigrations(fixture.tools, fixture.environment);
    const world = await testWorld("fixture/reference");
    const provisioned = await provisionTestWorld(fixture, world, "principal-summary");
    const storeSpace = "fixture.zz-household-store";
    const auth = livingHallAuthentication(provisioned, [storeSpace]);
    const sql = truthOf(fixture);
    await sql(`INSERT INTO clockgrove.world_memberships
      (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
      VALUES ('${auth.scope.tenantId}','${auth.scope.worldId}','${auth.scope.timelineId}','${auth.scope.spaceId}','principal-summary','summary-member','summary-persona',
        ARRAY['member'],ARRAY['runtime:world-observe'],'{"version":1,"allowedCategories":["public_scene"]}',statement_timestamp())`);

    await withClient(fixture.environment, async (client) => {
      const summary = new PostgreSqlAwaySummaryReader(client);
      const inspector = new PostgreSqlCausalInspector(client);
      const worker = new RuntimeWorker(auth.authenticator, {
        getSpace: () => {
          throw new Error("summary may not execute commands or models");
        },
        inspector,
        flashback: new PostgreSqlFlashbackReader(client, inspector, {
          artifacts: new PostgreSqlArtifactStore(client),
          decodeResource,
        }),
        observation: {
          observe: async () => {
            throw new Error("unexpected scene read");
          },
          summary: (scope, context, receipt) => summary.read(scope, context, receipt),
        },
      });
      const post = (route: string, fields: object = {}) =>
        worker.fetch(
          new Request(`http://local.test/v1/runtime/${route}`, {
            method: "POST",
            headers: { authorization: "Bearer hall-inspect", "content-type": "application/json" },
            body: JSON.stringify({ version: 1, ...auth.scope, ...fields }),
          }),
        );
      const run = async (key: string, type: string, payload: object, target = provisioned) => {
        const result = await executeWorldCommand(
          commandRequest(target, {
            ...advanceCommand(
              world,
              key,
              0n,
              BigInt(
                await sql(
                  `SELECT revision::text FROM clockgrove.partition_states WHERE space_id='${target.partition.route.spaceId}'`,
                ),
              ),
            ),
            type,
            payload,
          }),
          { journal: new PostgreSqlWorldCommandJournal(client), behavior: provisioned.behavior },
        );
        expect(result.outcome, JSON.stringify(result.value)).toBe("committed");
      };
      await run("summary-weather", "world.weather.set", { schemaVersion: 2, rainIntensity: 1000 });
      for (const key of ["summary-water-a", "summary-water-b"])
        await run(key, "resource.transfer", {
          schemaVersion: 1,
          fromObjectId: "fixture.household-water",
          toObjectId: "fixture.water-bowl",
          kind: "water",
          quantity: 1,
        });
      const sdk = new WorldClient("http://local.test", {
        fetch: async (input, init) => worker.fetch(new Request(input, init)),
      });
      const credential = async () => "hall-inspect";
      const signal = new AbortController().signal;
      const response = await post("away-summary");
      expect(response.status).toBe(200);
      const bytes = await response.text();
      expect(await (await post("away-summary")).text()).toBe(bytes);
      const other = {
        ...auth.scope,
        principalId: "principal-summary",
        partitionId: "summary-other-partition",
        spaceId: "summary-other-space",
        streamId: "summary-other-stream",
      };
      await sql(`INSERT INTO clockgrove.timeline_partitions
        (tenant_id,world_id,timeline_id,partition_id,space_id)
        VALUES ('${other.tenantId}','${other.worldId}','${other.timelineId}','${other.partitionId}','${other.spaceId}');
        INSERT INTO clockgrove.streams (tenant_id,world_id,timeline_id,partition_id,space_id,stream_id)
        VALUES ('${other.tenantId}','${other.worldId}','${other.timelineId}','${other.partitionId}','${other.spaceId}','${other.streamId}')`);
      const transfer = decodeEventBytes(
        Buffer.from(
          await sql(
            "SELECT encode(event_bytes,'base64') FROM clockgrove.events WHERE command_id='summary-water-b' AND event_type='resource.transferred'",
          ),
          "base64",
        ),
      );
      await new PostgreSqlJournal(client).execute(
        fixtureRequest(other, "summary-other-command", [
          fixtureDraft(other, "summary-other-event", {
            type: transfer.type,
            payload: transfer.payload,
          }),
        ]),
      );
      // The later public event is in a space this member cannot observe, including as a cursor head.
      expect(await (await post("away-summary")).text()).toBe(bytes);
      const store = {
        ...provisioned,
        partition: {
          ...provisioned.partition,
          route: {
            partitionId: decodeOpaqueId(
              `${world.birth.world.partitionId}:${storeSpace}`,
              "PartitionId",
            ),
            spaceId: decodeOpaqueId(storeSpace, "SpaceId"),
            streamId: decodeOpaqueId(
              `${world.birth.world.partitionId}:${storeSpace}:stream`,
              "StreamId",
            ),
          },
        },
      };
      const sibling = encodePartitionState({
        state: world.birth.state,
        randomState: world.birth.randomState,
        schedules: kernelModel(world).schedules,
      });
      const scheduledByCommandId = await sql(
        "SELECT scheduled_by_command_id FROM clockgrove.partition_schedules LIMIT 1",
      );
      await withClient(
        fixture.environment,
        async (admin) => {
          await admin.query(
            `INSERT INTO clockgrove.partition_states
          (tenant_id,world_id,timeline_id,partition_id,space_id,revision,covered_head_sequence,
           simulation_time,document_version,document,document_hash,state_hash)
         SELECT tenant_id,world_id,timeline_id,partition_id,space_id,$2,0,$3,$4,$5::jsonb,$6,$7
         FROM clockgrove.timeline_partitions WHERE space_id=$1`,
            [
              storeSpace,
              String(sibling.revision),
              String(sibling.simulationTime),
              sibling.documentVersion,
              JSON.stringify(sibling.document),
              sibling.documentHash,
              sibling.stateHash,
            ],
          );
          await insertInitialSchedules(
            admin,
            {
              ...auth.scope,
              partitionId: store.partition.route.partitionId,
              spaceId: store.partition.route.spaceId,
            },
            sibling.schedules.map((schedule) => ({ ...schedule, scheduledByCommandId })),
          );
        },
        fixture.environment.PGDATABASE,
        fixture.environment.PGUSER,
      );
      await run(
        "summary-store-weather",
        "world.weather.set",
        { schemaVersion: 2, rainIntensity: 0 },
        store,
      );
      expect(await (await post("away-summary")).text()).toBe(bytes);
      await sql(`INSERT INTO clockgrove.world_memberships
        (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
        VALUES ('${auth.scope.tenantId}','${auth.scope.worldId}','${auth.scope.timelineId}','${storeSpace}','principal-summary','summary-store-member','summary-store-persona',
          ARRAY['member'],ARRAY['runtime:world-observe'],'{"version":1,"allowedCategories":["public_scene"]}',statement_timestamp())`);
      const value = decodeWorldAwaySummary(await (await post("away-summary")).json());
      const storeEventId = decodeOpaqueId(
        await sql(
          "SELECT event_id FROM clockgrove.events WHERE command_id='summary-store-weather' AND event_type='weather.changed'",
        ),
        "EventId",
      );
      const storeWeather = value.items.find((item) => item.sourceEventIds.includes(storeEventId))!;
      expect(storeWeather.text).toBe("It is dry.");
      expect(storeWeather.sources).toEqual([
        { ...auth.scope, spaceId: storeSpace, eventId: storeEventId },
      ]);
      for (const update of [
        "revoked_at=statement_timestamp()",
        `revoked_at=NULL,privacy_ceiling='{"version":1,"allowedCategories":["operator_evidence"]}'`,
      ]) {
        await sql(
          `UPDATE clockgrove.world_memberships SET ${update} WHERE membership_id='summary-store-member'`,
        );
        expect(await (await post("away-summary")).text()).toBe(bytes);
      }
      await sql(
        `UPDATE clockgrove.world_memberships SET privacy_ceiling='{"version":1,"allowedCategories":["public_scene"]}' WHERE membership_id='summary-store-member'`,
      );
      expect(await sdk.readAwaySummary(credential, auth.scope, signal)).toEqual(value);
      expect([value.label, value.method, value.fromSimulationTime, value.toSimulationTime]).toEqual(
        [
          "Summary of events",
          "deterministic-grouping",
          "0",
          await sql(
            "SELECT max(simulation_time)::text FROM clockgrove.events WHERE privacy_class='public_scene'",
          ),
        ],
      );
      const water = value.items.find(
        (item) => item.objectId === "fixture.water-bowl" && item.category === "resource",
      )!;
      expect(water.text).toBe("Water moved from fixture.household-water to fixture.water-bowl.");
      const ids = JSON.parse(
        await sql(
          "SELECT json_agg(event_id ORDER BY journal_position DESC)::text FROM clockgrove.events WHERE command_id LIKE 'summary-water-%' AND event_type='resource.transferred'",
        ),
      );
      expect(water.sourceEventIds).toEqual(ids);
      expect(water.sources).toEqual(ids.map((eventId: string) => ({ ...auth.scope, eventId })));
      for (const source of [...water.sources, ...storeWeather.sources]) {
        const why = await post("why", source);
        expect(why.status).toBe(200);
        expect(decodeRecordedWhy(await why.json()).entry).toEqual({
          kind: "event",
          eventId: source.eventId,
        });
        const flashback = await post("flashback", source);
        expect(flashback.status).toBe(200);
        expect(decodeFlashback(await flashback.json()).entry).toEqual({ eventId: source.eventId });
      }
      const hidden = value.items.find((item) => item.text === "It is raining.")!;
      await sql(
        `UPDATE clockgrove.events SET privacy_class='private_cognition' WHERE event_id='${hidden.id}'`,
      );
      const narrowed = await (await post("away-summary")).text();
      expect(narrowed).not.toContain(hidden.id);
      expect(narrowed).not.toContain("It is raining.");
      const mark = await sdk.markSummaryRead(
        credential,
        auth.scope,
        value.readThroughEventId!,
        signal,
      );
      expect(mark.readThroughEventId).toBe(value.readThroughEventId);
      const empty = decodeWorldAwaySummary(await (await post("away-summary")).json());
      expect(empty.items).toEqual([]);
      expect(empty.fromSimulationTime).toBe(value.toSimulationTime);
      expect(empty.toSimulationTime).toBe(value.toSimulationTime);
      expect(await sql("SELECT count(*)::text FROM clockgrove.member_feed_cursors")).toBe("1");
      expect(await sql("SELECT principal_id FROM clockgrove.member_feed_cursors")).toBe(
        "principal-summary",
      );
      auth.withoutPublicScene();
      expect((await post("away-summary")).status).toBe(403);
    });
  });
});
