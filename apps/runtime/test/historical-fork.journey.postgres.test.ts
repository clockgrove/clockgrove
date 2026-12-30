// test-tier: 1
// test-seconds: 12
// test-claim: An owner reopens an earlier transaction on a playable, isolated branch that expires after 14 idle days and stays open on journal reads.
// test-reason: A native command must resume the historical queue and recorded random streams.

import type { ForkManifest } from "@clockgrove/application";
import {
  decodeConversationSession,
  decodeConversationTranscript,
  decodeOpaqueId,
} from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { PostgreSqlArtifactStore, PostgreSqlBranchTimelines } from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { decodeBrowserScope, WorldClient } from "../../../packages/client/src/index.js";
import { runtimeBindingManifest } from "../src/cloudflare-entry.js";
import { handleWorldMcpRequest } from "../src/world-mcp-server.js";
import { advanceCommand, withClient } from "./world-fixture.js";
import { fixtureArchiveAgeSql } from "./world-owner/archive-age.js";
import { enablePreviewInspection } from "./world-owner/authoring.js";
import { fixtureForkAuthor } from "./world-owner/fork.js";
import { nativeMcpApplication, nativeMcpClient } from "./world-owner/mcp.js";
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
      expect(
        await owner.request("/v1/runtime/previews/fork", {
          version: 1,
          ...owner.scope,
          forkRequestId: "missing-position",
        }),
      ).toMatchObject({ status: 400, body: { error: "invalid_world_command" } });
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
      const pending = await owner.sql(
        `SELECT journal_position FROM clockgrove.events WHERE command_id='kept-choice' AND event_type='lifecycle.conceived'`,
      );
      expect(
        await owner.sql(`SELECT (clockgrove.fork_cut_at(p.tenant_id,p.world_id,p.timeline_id,p.xid,
          btrim(p.barrier->>'snapshot')::pg_snapshot) #> '{cut,ruleBaseline,incomplete}') ? e.partition_id
        FROM clockgrove.events e JOIN clockgrove.fork_points p
          ON (p.tenant_id,p.timeline_id,p.xid)=(e.tenant_id,e.timeline_id,e.transaction_id)
        WHERE e.journal_position='${pending}' AND e.timeline_id='${live}'`),
      ).toBe("t");
      expect(
        (await owner.request(`/scene/rule-passes?${new URLSearchParams(owner.scope)}`, null)).body,
      ).toEqual({ settled: true });
      await owner.sql(
        "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-operate') WHERE principal_id='principal-runtime'",
      );
      const control = await owner.submit({
        ...advanceCommand(owner.world, "settled", boundary, null),
        type: "DisableRule",
        payload: { schemaVersion: 1, ruleId: "fixture.on-choice" },
      });
      expect(control.status, JSON.stringify(control.body)).toBe(200);
      const position = await owner.sql(
        "SELECT journal_position FROM clockgrove.events WHERE command_id='settled' AND event_type='RuleControlChanged'",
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
        const sdk = new WorldClient("http://local.test", {
          fetch: (input, init) => owner.fetch(new Request(input, init)),
        });
        const fork = (forkRequestId: string, journalPosition = position) =>
          sdk.forkAt(
            owner.token,
            { ...decodeBrowserScope(owner.scope), forkRequestId, journalPosition },
            new AbortController().signal,
          );
        await role("member");
        await expect(fork("copy")).rejects.toMatchObject({ status: 403 });
        await role("owner");
        const before = await unchanged();
        await expect(fork("missing", "9223372036854775807")).rejects.toMatchObject({
          reason: "fork_point_unavailable",
        });
        const copy = await fork("copy");
        expect(
          await owner.sql(`SELECT string_agg(status::text,',' ORDER BY outcome_id) FROM clockgrove.inspection_outcomes
          WHERE operation='previews/fork' AND principal_id='principal-runtime' AND world_id='${owner.scope.worldId}'
            AND (status=403 OR (allowed AND copy_timeline_id='${copy.timelineId}' AND page->>'journalPosition'='${position}'))`),
        ).toBe("403,200");
        const digest = () =>
          owner.sql(
            `SELECT manifest_hash FROM clockgrove.fork_manifests WHERE branch_timeline_id='${copy.timelineId}'`,
          );
        const firstHash = await digest();
        await role("member");
        await expect(fork("copy")).rejects.toMatchObject({ status: 403 });
        await role("owner");
        expect(await fork("copy")).toEqual(copy);
        expect(await digest()).toBe(firstHash);
        await expect(fork("copy", "1")).rejects.toMatchObject({ reason: "fork_request_conflict" });
        const manifest: ForkManifest = JSON.parse(
          await owner.sql(
            `SELECT manifest FROM clockgrove.fork_manifests WHERE branch_timeline_id='${copy.timelineId}'`,
          ),
        );
        expect(manifest.partitionHeads.find((h) => h.spaceId === spaceId)?.stateHash).toBe(
          original,
        );
        expect(
          manifest.randomState.flatMap((r) => r.streams).find((s) => s.name === "lifecycle"),
        ).toMatchObject({ draws: "1", state: ["66453493", "-83558395", "160", "320"] });
        expect(
          await owner.sql(
            `SELECT count(*) FROM clockgrove.inspector_accesses WHERE principal_id='principal-runtime' AND subject='journal' AND reason_code='served'`,
          ),
        ).toBe("1");
        expect(JSON.stringify(manifest)).not.toContain(text);
        expect(JSON.stringify(copy)).not.toContain(text);
        const hidden = await post("conversations/read", copy.timelineId, { sessionId });
        expect(hidden.status).toBe(403);
        expect(JSON.stringify(hidden.body)).not.toContain(text);
        await advance(copy.timelineId, "independent", boundary + 300000n);
        expect(await unchanged()).toBe(before);
        expect(
          await owner.sql(
            `SELECT simulation_time FROM clockgrove.partition_states WHERE timeline_id='${copy.timelineId}' AND space_id='${spaceId}'`,
          ),
        ).toBe(String(boundary + 300000n));
        expect(
          await owner.sql(
            "SELECT count(*) FROM clockgrove.timelines WHERE kind='branch' AND state='active'",
          ),
        ).toBe("1");
        const settled = await fork("slot-1", pending);
        expect(
          await owner.sql(
            `SELECT manifest #> '{ruleBaseline,controls}' FROM clockgrove.fork_manifests WHERE branch_timeline_id='${settled.timelineId}'`,
          ),
        ).toBe("[]");
        await owner.sql(
          `UPDATE clockgrove.world_memberships SET privacy_ceiling='{"version":1,"allowedCategories":["public_scene","private_cognition","conversation","operator_evidence"]}' WHERE principal_id='principal-runtime'`,
        );
        const application = nativeMcpApplication(owner);
        const mcp = nativeMcpClient(
          "copy-owner",
          async () => "local-reader-session",
          (request) => handleWorldMcpRequest(application, request),
        );
        await mcp.connect();
        try {
          const page = await mcp.value("world_journal", { schemaVersion: 1, ...owner.scope });
          expect(page.ok).toBe(true);
          const choice = page.value.events.find(
            (event: { commandId: string }) => event.commandId === "settled",
          );
          expect(choice.journalPosition).toBe(position);
          const opened = await mcp.value("world_fork", {
            version: 1,
            ...owner.scope,
            forkRequestId: "slot-2",
            journalPosition: choice.journalPosition,
          });
          expect(opened.ok, JSON.stringify(opened)).toBe(true);
          const same = await fork("slot-2", choice.journalPosition);
          expect(opened.value).toEqual(same);
          for (let index = 3; index < 8; index++) await fork("slot-" + index);
          await expect(fork("full")).rejects.toMatchObject({ reason: "branch_limit" });
          const close = () =>
            sdk.closeCopy(
              owner.token,
              { ...decodeBrowserScope(owner.scope), branchTimelineId: same.timelineId },
              new AbortController().signal,
            );
          await role("member");
          await expect(close()).rejects.toMatchObject({ status: 403 });
          await role("owner");
          expect(await close()).toEqual(same);
          expect(
            await mcp.value("world_close_copy", {
              version: 1,
              ...owner.scope,
              branchTimelineId: same.timelineId,
            }),
          ).toMatchObject({ ok: true, value: same });
          const idle = await fork("after-close");
          const target = `WHERE timeline_id='${idle.timelineId}'`;
          const age = (days: number) =>
            owner.sql(
              `UPDATE clockgrove.timelines SET copy_active_at=now()-interval '${days} days' ${target}`,
            );
          await age(13);
          await owner.reconcileDispatches(runtimeBindingManifest.crons.snapshots);
          expect(await owner.sql(`SELECT state FROM clockgrove.timelines ${target}`)).toBe(
            "active",
          );
          const journal = await mcp.value("world_journal", { schemaVersion: 1, ...idle });
          expect(journal.ok, JSON.stringify(journal)).toBe(true);
          expect(
            await owner.sql(
              `SELECT copy_active_at > now()-interval '1 minute' FROM clockgrove.timelines ${target}`,
            ),
          ).toBe("t");
          await age(14);
          await owner.reconcileDispatches(runtimeBindingManifest.crons.snapshots);
          expect(
            await owner.sql(
              `SELECT state FROM clockgrove.timelines WHERE timeline_id='${idle.timelineId}'`,
            ),
          ).toBe("archived");
          await fork("after-idle");
        } finally {
          await mcp.client.close();
        }
        await expect(fork("over-limit")).rejects.toMatchObject({ reason: "branch_limit" });
        const branches = new PostgreSqlBranchTimelines(client, { artifacts, decodeResource });
        await branches.archive(context, copy.timelineId);
        expect(await branches.retireNextArchived()).toBe(false);
        await fork("released-slot");
        await owner.sql(fixtureArchiveAgeSql(copy.timelineId, "7 days"));
        expect(await branches.retireNextArchived()).toBe(true);
        await expect(fork("copy")).rejects.toMatchObject({ reason: "timeline_missing" });
      });
    },
    { modelRoutes: false, ruleExecution: "on" },
  );
});
