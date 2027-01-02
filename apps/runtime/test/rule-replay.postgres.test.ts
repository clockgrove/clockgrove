// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: Rule replay crosses private journal positions without their content and refuses real
//   gaps and foreign principals
import { WORLD_KERNEL_EVENT_TYPES } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { PostgreSqlRuleReplayReader, withClientTransaction } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

process.env.NATIVE_RULE_EXECUTION = "on";
const FILE = "apps/runtime/test/rule-replay.postgres.test.ts";
const parent = !isNativeWorldOwnerChild();
it.skipIf(!parent)("proves privacy-preserving rule replay on the native owner", () =>
  runNativeWorldOwnerProcess(FILE, "fixture", { testNamePattern: "crosses private positions" }),
);
it.skipIf(parent)(
  "crosses private positions without reading their content and refuses a real gap",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const weather = async (id: string, rainIntensity: number) => {
        expect(
          (
            await owner.submit({
              ...advanceCommand(owner.world, id, 0n, null),
              type: "world.weather.set",
              payload: { schemaVersion: 2, rainIntensity },
            })
          ).status,
        ).toBe(200);
        expect(
          (await owner.request(`/scene/rule-passes?${new URLSearchParams(owner.scope)}`, null))
            .body,
        ).toEqual({ settled: true });
      };
      await weather("before-private", 1000);
      const sequences: string[] = [];
      for (const [eventId, privacy] of [
        ["private-marker", "conversation"],
        ["cognition-marker", "private_cognition"],
      ]) {
        sequences.push(
          await owner.sql(`
      WITH source AS (SELECT * FROM clockgrove.events WHERE command_id='before-private' ORDER BY partition_sequence DESC LIMIT 1),
      inserted AS (
        INSERT INTO clockgrove.events OVERRIDING SYSTEM VALUE
        SELECT (jsonb_populate_record(NULL::clockgrove.events, to_jsonb(source) || jsonb_build_object(
          'event_id','${eventId}','event_type','RuntimeNoOpAccepted',
          'partition_sequence',source.partition_sequence+1,'stream_sequence',source.stream_sequence+1,
          'journal_position',nextval('clockgrove.events_journal_position_seq'),
          'privacy_class','${privacy}','principal_id','private-author',
          'payload',jsonb_build_object('text','never-read-${privacy}'),
          'event_bytes','\\x7b7d'))).* FROM source RETURNING *
      ), partition_head AS (
        UPDATE clockgrove.timeline_partitions p SET head_sequence=i.partition_sequence FROM inserted i
        WHERE (p.tenant_id,p.timeline_id,p.partition_id)=(i.tenant_id,i.timeline_id,i.partition_id)
      ), stream_head AS (
        UPDATE clockgrove.streams s SET current_sequence=i.stream_sequence FROM inserted i
        WHERE (s.tenant_id,s.timeline_id,s.stream_id)=(i.tenant_id,i.timeline_id,i.stream_id)
      ) SELECT partition_sequence FROM inserted`),
        );
      }
      const sequence = sequences[0] as string;
      expect(
        (await owner.request(`/scene/rule-passes?${new URLSearchParams(owner.scope)}`, null)).body,
      ).toEqual({ settled: false });
      await weather("after-private", 3000);
      expect(
        await owner.sql(
          `SELECT bool_and(c.covered_sequence=p.head_sequence) FROM clockgrove.rule_pass_cursors c JOIN clockgrove.timeline_partitions p USING(tenant_id,timeline_id,partition_id)`,
        ),
      ).toBe("t");
      expect(
        await owner.sql(
          "SELECT count(*) FROM clockgrove.rule_firings WHERE disposition='committed' AND rule_id LIKE 'beacon.rain-%'",
        ),
      ).toBe("4");
      const allowed = (
        await owner.sql(
          "SELECT string_agg(event_type, ' ') FROM clockgrove.event_type_uses WHERE use = 'replayed'",
        )
      )
        .split(" ")
        .sort();
      expect(allowed).toEqual(
        [
          ...WORLD_KERNEL_EVENT_TYPES,
          "ClockPolicyChanged",
          "VisitorTransition",
          "visitor.brought",
          "visitor.care",
          "visitor.commons",
          "visitor.ended",
          "visitor.fastening",
          "visitor.mobility",
          "visitor.quiet",
          "visitor.referee",
          "visitor.standing",
          "visitor.use",
          "visitor.withdrawn",
        ].sort(),
      );
      const authorization = {
        tenantId: decodeOpaqueId(owner.scope.tenantId, "TenantId"),
        principalId: decodeOpaqueId(`system:world:${owner.scope.worldId}`, "PrincipalId"),
        privacyCeiling: { version: 1 as const, allowedCategories: ["public_scene" as const] },
      };
      const partitionId = await owner.sql(
        "SELECT partition_id FROM clockgrove.events WHERE event_id='private-marker'",
      );
      const scope = {
        tenantId: authorization.tenantId,
        timelineId: decodeOpaqueId(owner.scope.timelineId, "TimelineId"),
        partitionId: decodeOpaqueId(partitionId, "PartitionId"),
      };
      await owner.withSqlClient(async (client) => {
        await client.query("SET ROLE clockgrove_runtime");
        expect((await client.query("SELECT current_user")).rows).toEqual([
          { current_user: "clockgrove_runtime" },
        ]);
        const rows = await withClientTransaction(client, { authorization }, () =>
          client.query("SELECT entry FROM clockgrove.rule_replay_positions($1,$2,$3,$4,$5,$6)", [
            scope.tenantId,
            owner.scope.worldId,
            scope.timelineId,
            scope.partitionId,
            sequence,
            sequences[1],
          ]),
        );
        expect(rows.rows).toEqual([
          {
            entry: {
              partitionSequence: sequence,
              eventId: "private-marker",
              type: "RuntimeNoOpAccepted",
            },
          },
          {
            entry: {
              partitionSequence: sequences[1],
              eventId: "cognition-marker",
              type: "RuntimeNoOpAccepted",
            },
          },
        ]);
        const reader = new PostgreSqlRuleReplayReader(client, authorization, owner.scope.worldId);
        expect(
          await reader.readPartition(scope, { from: BigInt(sequence), to: BigInt(sequence) }),
        ).toEqual([
          {
            partitionSequence: BigInt(sequence),
            eventId: "private-marker",
            type: "RuntimeNoOpAccepted",
          },
        ]);
        for (const denied of [
          { ...authorization, principalId: decodeOpaqueId("principal-outsider", "PrincipalId") },
          { ...authorization, tenantId: decodeOpaqueId("tenant-other", "TenantId") },
        ]) {
          await expect(
            new PostgreSqlRuleReplayReader(client, denied, owner.scope.worldId).readPartition(
              scope,
            ),
          ).rejects.toMatchObject({ code: "42501" });
        }
        await expect(
          new PostgreSqlRuleReplayReader(client, authorization, "world-other").readPartition(scope),
        ).rejects.toMatchObject({ code: "42501" });
        const physicalSequence = await owner.sql(
          "SELECT partition_sequence FROM clockgrove.events WHERE command_id='before-private' AND event_type='weather.changed'",
        );
        const original = await owner.sql(
          "SELECT encode(event_bytes,'hex') FROM clockgrove.events WHERE command_id='before-private' AND event_type='weather.changed'",
        );
        for (const mutation of [
          "event_bytes=convert_to(jsonb_set(convert_from(event_bytes,'UTF8')::jsonb,'{payload}', '\"corrupt-only-bytes\"'::jsonb)::text,'UTF8')",
          "privacy_class='conversation'",
        ]) {
          await owner.sql(`SET session_replication_role=replica; UPDATE clockgrove.events SET ${mutation}
            WHERE command_id='before-private' AND event_type='weather.changed'`);
          await expect(
            reader.readPartition(scope, {
              from: BigInt(physicalSequence),
              to: BigInt(physicalSequence),
            }),
          ).rejects.toMatchObject({ reason: "malformed-event" });
          await owner.sql(`SET session_replication_role=replica; UPDATE clockgrove.events
            SET event_bytes=decode('${original}','hex'),privacy_class='public_scene'
            WHERE command_id='before-private' AND event_type='weather.changed'`);
        }
        await owner.sql("UPDATE clockgrove.timeline_partitions SET head_sequence=head_sequence+1");
        await expect(reader.readPartition(scope)).rejects.toMatchObject({ reason: "sequence-gap" });
        await owner.sql("UPDATE clockgrove.timeline_partitions SET head_sequence=head_sequence-1");
        await owner.sql(
          "SET session_replication_role=replica; DELETE FROM clockgrove.events WHERE event_id='private-marker'",
        );
        await expect(reader.readPartition(scope)).rejects.toMatchObject({ reason: "sequence-gap" });
      });
    });
  },
);
