// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 8
// test-claim: Authorized deterministic world-wide away summaries cite real Why and flashback
//   sources and advance only the caller cursor.
import {
  decodeCanonicalNode,
  encodeCanonicalNode,
  encodePartitionState,
  executeWorldCommand,
} from "@clockgrove/application";
import {
  decodeEventBytes,
  decodeFlashback,
  decodeOpaqueId,
  decodeRecordedWhy,
  decodeWorldAwaySummary,
} from "@clockgrove/contracts";
import { simulationTimeMs } from "@clockgrove/kernel";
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
import { replaceStoredState } from "./stored-state.js";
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
      let pageReads = 0;
      let headReads = 0;
      let afterPageRead: (() => Promise<void>) | undefined;
      const summary = new PostgreSqlAwaySummaryReader({
        query: async (text, values) => {
          if (text.includes("SELECT candidate.transaction_id")) headReads++;
          const result = await client.query(text, values);
          if (text.includes("SELECT candidate.event_bytes")) {
            pageReads++;
            const hook = afterPageRead;
            afterPageRead = undefined;
            await hook?.();
          }
          return result;
        },
      });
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
          summary: (scope, context, receipt, after) => summary.read(scope, context, receipt, after),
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
            ...(type.startsWith("social.")
              ? {
                  attribution: {
                    effectiveActorId: "fixture.dependent",
                    causalRootActionId: decodeOpaqueId(key, "ActionId"),
                  },
                }
              : {}),
            type,
            payload,
          }),
          { journal: new PostgreSqlWorldCommandJournal(client), behavior: provisioned.behavior },
        );
        expect(result.outcome, JSON.stringify(result.value)).toBe("committed");
      };
      await run("summary-weather", "world.weather.set", { schemaVersion: 2, rainIntensity: 1000 });
      const longTransferCommand = `summary-water-${"é".repeat(2101)}`;
      for (const key of ["summary-water-a", longTransferCommand])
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
            `SELECT encode(event_bytes,'base64') FROM clockgrove.events WHERE command_id='${longTransferCommand}' AND event_type='resource.transferred'`,
          ),
          "base64",
        ),
      );
      await new PostgreSqlJournal(client).execute(
        fixtureRequest(other, "summary-other-command", [
          fixtureDraft(other, "summary-other-event", {
            type: transfer.type,
            payload: transfer.payload,
            simulationTime: transfer.simulationTime,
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
          await admin.query(replaceStoredState(store.partition.route.partitionId, sibling));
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
          String(world.birth.state.simulationTime),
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
      expect(water.sourceEventIds).toContain(`${longTransferCommand}:event:0`);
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
      // A populated page cannot combine scopes revoked at different read snapshots.
      afterPageRead = async () => {
        await sql(`BEGIN;
          UPDATE clockgrove.world_memberships SET revoked_at=statement_timestamp() WHERE membership_id='summary-store-member';
          INSERT INTO clockgrove.world_memberships
          (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
          VALUES ('${other.tenantId}','${other.worldId}','${other.timelineId}','${other.spaceId}','principal-summary','summary-switched-member','summary-switched-persona',
            ARRAY['member'],ARRAY['runtime:world-observe'],'{"version":1,"allowedCategories":["public_scene"]}',statement_timestamp());
          COMMIT`);
      };
      // Restore an unread event so both spaces contribute to the next response.
      await sql("DELETE FROM clockgrove.member_feed_cursors");
      expect((await post("away-summary")).status).toBe(403);
      expect(afterPageRead).toBeUndefined();
      await sql(`UPDATE clockgrove.world_memberships SET revoked_at=NULL WHERE membership_id='summary-store-member';
        UPDATE clockgrove.world_memberships SET revoked_at=statement_timestamp() WHERE membership_id='summary-switched-member'`);
      const restored = decodeWorldAwaySummary(await (await post("away-summary")).json());
      await sdk.markSummaryRead(credential, auth.scope, restored.readThroughEventId!, signal);

      const due = world.birth.state.simulationTime + 1n;
      for (const key of ["pending", "broken", "kept", "expired"]) {
        await run(key, "social.promise", {
          schemaVersion: 1,
          recipientId: "fixture.companion",
          text: "Bring water",
          deadline: key === "expired" ? due : due + 1n,
        });
      }
      await run("break", "social.promise-break", { schemaVersion: 1, promiseId: "broken" });
      await run("keep", "social.promise-keep", { schemaVersion: 1, promiseId: "kept" });
      await run("expire", "world.advance", {
        schemaVersion: 1,
        targetTime: due,
        maxInputs: 64,
        maxEvents: 256,
      });
      const promises = await sdk.readAwaySummary(credential, auth.scope, signal);
      const expiryId = await sql(
        "SELECT event_id FROM clockgrove.events WHERE event_type='social.promise-expired'",
      );
      const expected = [
        ["pending", due + 1n, ["pending:event:0"]],
        ["broken", due + 1n, ["break:event:0", "broken:event:0"]],
        ["expired", due, [expiryId, "expired:event:0"]],
        ["kept", due + 1n, ["keep:event:0", "kept:event:0"]],
      ] as const;
      expect(
        promises.items.filter((item) => item.text.startsWith("Needs attention.")),
      ).toHaveLength(3);
      for (const [status, deadline, ids] of expected) {
        const item = promises.items.find((entry) => entry.id === ids[0])!;
        expect(item.text).toBe(
          `${status === "kept" ? "" : "Needs attention. "}Promise ${status} from fixture.dependent to fixture.companion (due ${deadline} ms): Bring water`,
        );
        expect(item.sourceEventIds).toEqual(ids);
        expect(item.sources).toEqual(ids.map((eventId) => ({ ...auth.scope, eventId })));
      }
      await sdk.markSummaryRead(credential, auth.scope, promises.readThroughEventId!, signal);

      // The checkpoint clock can lead another space's later-committed simulation events.
      const pageScope = {
        ...auth.scope,
        principalId: "principal-summary",
        ...provisioned.partition.route,
      };
      const lateTime = simulationTimeMs(transfer.simulationTime + 1000n);
      const journal = new PostgreSqlJournal(client);
      await journal.execute(
        fixtureRequest(pageScope, "summary-clock-lead", [
          fixtureDraft(pageScope, "summary-clock-lead-event", {
            type: "RuntimeNoOpAccepted",
            simulationTime: lateTime,
          }),
        ]),
      );
      const lead = decodeWorldAwaySummary(await (await post("away-summary")).json());
      await sdk.markSummaryRead(credential, auth.scope, lead.readThroughEventId!, signal);
      const kernelTransfer = decodeCanonicalNode(
        (transfer.payload as { kernelEvent: unknown }).kernelEvent,
      ) as object;
      const refundPayload = {
        kernelEvent: encodeCanonicalNode({
          ...kernelTransfer,
          type: "resource.purchase-refunded",
          simulationTime: transfer.simulationTime,
          payload: {
            purchaseId: "summary-refund",
            principalId: "principal-summary",
            objectId: "fixture.water-bowl",
            kind: "water",
            quantity: 0,
          },
        }),
      };
      await journal.execute(
        fixtureRequest(pageScope, "summary-bounded-page", [
          ...Array.from({ length: 100 }, (_, index) =>
            fixtureDraft(pageScope, `summary-noop-${index}`, {
              type: "RuntimeNoOpAccepted",
              simulationTime: lateTime,
            }),
          ),
        ]),
      );
      const laggingScope = { ...pageScope, ...store.partition.route };
      await journal.execute(
        fixtureRequest(laggingScope, "summary-lagging-refund", [
          fixtureDraft(laggingScope, "summary-zero-refund", {
            type: "resource.purchase-refunded",
            simulationTime: transfer.simulationTime,
            payload: refundPayload,
          }),
        ]),
      );
      pageReads = 0;
      const portion = decodeWorldAwaySummary(await (await post("away-summary")).json());
      expect(pageReads).toBe(1);
      expect(headReads).toBe(0);
      expect(portion.items).toEqual([]);
      expect(portion.readThroughEventId).toBe("summary-noop-99");
      expect([portion.fromSimulationTime, portion.toSimulationTime]).toEqual([
        String(lateTime),
        String(lateTime),
      ]);
      expect(portion.nextAfterEventId).toBe("summary-noop-99");
      const cursorBefore = await sql(
        "SELECT journal_position::text FROM clockgrove.member_feed_cursors",
      );
      pageReads = 0;
      const lagging = await sdk.readAwaySummary(
        credential,
        auth.scope,
        signal,
        portion.nextAfterEventId,
      );
      expect(pageReads).toBe(1);
      expect(lagging.nextAfterEventId).toBeUndefined();
      expect(await sql("SELECT journal_position::text FROM clockgrove.member_feed_cursors")).toBe(
        cursorBefore,
      );
      expect(decodeWorldAwaySummary(await (await post("away-summary")).json())).toEqual(portion);
      for (const eventId of [hidden.id, "summary-other-event", "unknown-summary-event"]) {
        expect((await post("away-summary", { afterEventId: eventId })).status).toBe(403);
        expect((await post("away-summary/read", { readThroughEventId: eventId })).status).toBe(403);
      }
      expect([lagging.fromSimulationTime, lagging.toSimulationTime]).toEqual([
        String(transfer.simulationTime),
        String(lateTime),
      ]);
      expect(lagging.items.map((item) => item.text)).toEqual([
        "A purchase refund was recorded; no water was removed from fixture.water-bowl.",
      ]);
      expect(lagging.items[0]!.sourceEventIds).toEqual(["summary-zero-refund"]);
      expect(lagging.items[0]!.simTimeMs).toBe(transfer.simulationTime);
      await sdk.markSummaryRead(credential, auth.scope, lagging.readThroughEventId!, signal);
      expect((await post("away-summary", { afterEventId: portion.nextAfterEventId })).status).toBe(
        403,
      );
      const finished = decodeWorldAwaySummary(await (await post("away-summary")).json());
      expect(finished.readThroughEventId).toBeNull();
      expect([finished.fromSimulationTime, finished.toSimulationTime]).toEqual([
        String(lateTime),
        String(lateTime),
      ]);
      auth.withoutPublicScene();
      expect((await post("away-summary")).status).toBe(403);
    });
  });
});
