// test-tier: 1
// test-seconds: 12
// test-claim: An owner reopens an earlier transaction on a playable, isolated and expiring branch.
// test-reason: A native command must resume the historical queue and recorded random streams.

import { AuthorizationRefusedError } from "@clockgrove/application";
import {
  decodeConversationSession,
  decodeConversationTranscript,
  decodeOpaqueId,
} from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  PostgreSqlArtifactStore,
  PostgreSqlBranchTimelines,
  PostgreSqlTimelineForks,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { advanceCommand, withClient } from "./world-fixture.js";
import { fixtureArchiveAgeSql } from "./world-owner/archive-age.js";
import { enablePreviewInspection } from "./world-owner/authoring.js";
import { fixtureForkAuthor, fixtureForkRequest } from "./world-owner/fork.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("reopens a recorded choice without changing or notifying live play", async () => {
  await runNativeWorldOwnerJourney(
    "fixture/reference",
    async (owner) => {
      await enablePreviewInspection(owner);
      const { timelineId: live, spaceId } = owner.scope;
      // The native harness grants only the entry space. Inspection covers every place.
      await owner.sql(`INSERT INTO clockgrove.world_memberships
        SELECT (jsonb_populate_record(m,jsonb_build_object('space_id',p.space_id,
          'membership_id','inspect-'||p.space_id))).*
        FROM clockgrove.world_memberships m JOIN (SELECT DISTINCT tenant_id,timeline_id,space_id
          FROM clockgrove.timeline_partitions) p USING(tenant_id,timeline_id)
        WHERE m.principal_id='principal-runtime' AND m.space_id<>p.space_id ON CONFLICT DO NOTHING`);
      const role = (role: string) =>
        owner.sql(
          `UPDATE clockgrove.world_memberships SET roles=ARRAY['${role}'] WHERE principal_id='principal-runtime'`,
        );
      await role("owner");
      const context = constructTrustedExecutionContext({
        ...fixtureForkAuthor(owner, "inspect"),
        roles: ["owner"],
        grants: ["runtime:world-author", "runtime:world-inspect", "runtime:world-command"],
        spaceId,
        worldMembershipId: await owner.sql(
          `SELECT membership_id FROM clockgrove.world_memberships WHERE principal_id='principal-runtime' AND space_id='${spaceId}'`,
        ),
      });
      const advance = async (timelineId: string, key: string, time: bigint) => {
        const command = advanceCommand(owner.world, key, time, null, {
          maxInputs: 1024,
          maxEvents: 4096,
        });
        const response = await owner.submit(
          {
            ...command,
            target: { ...command.target, timelineId: decodeOpaqueId(timelineId, "TimelineId") },
          },
          { timelineId },
        );
        expect(response.status, JSON.stringify(response.body)).toBe(200);
      };
      const post = (route: string, timelineId: string, fields: object) =>
        owner.request("/v1/runtime/" + route, {
          version: 1,
          ...owner.scope,
          timelineId,
          ...fields,
        });
      const { sessionId } = decodeConversationSession(
        (
          await post("conversations/create", live, {
            actorId: "fixture.keeper",
            channel: "fake",
            threadId: "private",
          })
        ).body,
      );
      const text = "fixture:breaker a quiet conversation";
      const talk = await post("talk", live, { sessionId, messageId: "private-input", text });
      expect(talk.status, JSON.stringify(talk.body)).toBe(200);
      const transcript = await post("conversations/read", live, { sessionId });
      expect(decodeConversationTranscript(transcript.body).messages[0]?.text).toBe(text);
      await owner.sql(
        `UPDATE clockgrove.world_memberships SET privacy_ceiling='${JSON.stringify(context.privacyCeiling)}' WHERE principal_id='principal-runtime'`,
      );
      const boundary = 9_072_000_000n;
      await advance(live, "kept-choice", boundary);
      const position = await owner.sql(
        `SELECT journal_position FROM clockgrove.events WHERE command_id='kept-choice' AND event_type='lifecycle.conceived'`,
      );
      const hash = () =>
        owner.sql(
          `SELECT state_hash FROM clockgrove.partition_states WHERE timeline_id='${live}' AND space_id='${spaceId}'`,
        );
      const original = await hash();
      await advance(live, "later", boundary + 600000n);
      expect(await hash()).not.toBe(original);
      await owner.sql(`INSERT INTO clockgrove.pilot_world_budgets (tenant_id,world_id,reserved_microusd)
        VALUES ('${owner.scope.tenantId}','${owner.scope.worldId}',12345)
        ON CONFLICT (tenant_id,world_id) DO UPDATE SET reserved_microusd=12345`);
      const unchanged = () =>
        owner.sql(`SELECT jsonb_build_array(
(SELECT jsonb_agg(state_hash ORDER BY partition_id) FROM clockgrove.partition_states WHERE timeline_id='${live}'),
(SELECT count(*) FROM clockgrove.events WHERE timeline_id='${live}'),
(SELECT count(*) FROM clockgrove.event_dispatches WHERE timeline_id='${live}'),
(SELECT jsonb_agg(to_jsonb(m) ORDER BY membership_id) FROM clockgrove.world_memberships m WHERE timeline_id='${live}'),
(SELECT jsonb_agg(to_jsonb(b)) FROM clockgrove.pilot_world_budgets b))`);
      await withClient(owner.fixture.environment, async (client) => {
        const artifacts = new PostgreSqlArtifactStore(client);
        const forks = new PostgreSqlTimelineForks(client, { artifacts });
        const fork = (id: string, journalPosition = position) =>
          forks.fork(context, { ...fixtureForkRequest(owner, id), journalPosition });
        await role("member");
        await expect(fork("copy")).rejects.toBeInstanceOf(AuthorizationRefusedError);
        await role("owner");
        const before = await unchanged();
        await expect(fork("missing", "9223372036854775807")).rejects.toMatchObject({
          code: "fork_point_unavailable",
        });
        const copy = await fork("copy");
        await role("member");
        await expect(fork("copy")).rejects.toBeInstanceOf(AuthorizationRefusedError);
        await role("owner");
        expect((await fork("copy")).manifestHash).toBe(copy.manifestHash);
        await expect(fork("copy", "1")).rejects.toMatchObject({ code: "fork_request_conflict" });
        expect(copy.manifest.partitionHeads.find((h) => h.spaceId === spaceId)?.stateHash).toBe(
          original,
        );
        expect(
          copy.manifest.randomState.flatMap((r) => r.streams).find((s) => s.name === "lifecycle"),
        ).toMatchObject({ draws: "1", state: ["66453493", "-83558395", "160", "320"] });
        expect(
          await owner.sql(
            `SELECT count(*) FROM clockgrove.inspector_accesses WHERE principal_id='principal-runtime' AND subject='journal' AND reason_code='served'`,
          ),
        ).toBe("1");
        expect(JSON.stringify(copy)).not.toContain(text);
        const hidden = await post("conversations/read", copy.branchTimelineId, { sessionId });
        expect(hidden.status).toBe(403);
        expect(JSON.stringify(hidden.body)).not.toContain(text);
        await advance(copy.branchTimelineId, "independent", boundary + 300000n);
        expect(await unchanged()).toBe(before);
        expect(
          await owner.sql(
            `SELECT simulation_time FROM clockgrove.partition_states WHERE timeline_id='${copy.branchTimelineId}' AND space_id='${spaceId}'`,
          ),
        ).toBe(String(boundary + 300000n));
        expect(
          await owner.sql(
            "SELECT count(*) FROM clockgrove.timelines WHERE kind='branch' AND state='active'",
          ),
        ).toBe("1");
        for (let index = 1; index < 8; index++) await fork("slot-" + index);
        await expect(fork("over-limit")).rejects.toMatchObject({ code: "branch_limit" });
        const branches = new PostgreSqlBranchTimelines(client, { artifacts, decodeResource });
        await branches.archive(context, copy.branchTimelineId);
        expect(await branches.retireNextArchived()).toBe(false);
        await fork("released-slot");
        await owner.sql(fixtureArchiveAgeSql(copy.branchTimelineId, "7 days"));
        expect(await branches.retireNextArchived()).toBe(true);
        await expect(fork("copy")).rejects.toMatchObject({ code: "timeline_missing" });
      });
    },
    { modelRoutes: false },
  );
});
