// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 5
// test-claim: A world system principal retires expired physical branches atomically and preserves
//   pinned live snapshots
import { decodeForkRequest, executeWorldCommand } from "@clockgrove/application";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  PostgreSqlArtifactStore,
  PostgreSqlBranchTimelines,
  PostgreSqlTimelineForks,
  PostgreSqlWorldCommandJournal,
  withClientTransaction,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import {
  applyMigrations,
  withDisposableDatabase,
  // @ts-expect-error -- repository-local JavaScript helper has no declaration file.
} from "../../../scripts/database/lib.mjs";
import { testPlayerCaller } from "./trusted-context.js";
import {
  advanceCommand,
  commandRequest,
  type DatabaseFixture,
  type ProvisionedPartition,
  provisionTestWorld,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";
import { fixtureArchiveAgeSql } from "./world-owner/archive-age.js";

async function authorizeLiveAuthor(truth: ReturnType<typeof truthOf>, p: ProvisionedPartition) {
  const { target, route } = p.partition;
  const live = constructTrustedExecutionContext({
    ...testPlayerCaller,
    ...target,
    version: 1,
    principalId: p.authorization.principalId,
    worldMembershipId: "retention-member",
    personaId: "retention-persona",
    spaceId: route.spaceId,
    roles: [],
    grants: ["runtime:world-author", "runtime:world-inspect", "runtime:world-command"],
    privacyCeiling: { version: 1, allowedCategories: ["public_scene", "private_cognition"] },
    correlationId: "retention-correlation",
    requestId: "retention-fork",
    codeVersion: "test",
    protocolVersion: 1,
  });
  await truth(`INSERT INTO clockgrove.world_memberships
      (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
      VALUES ('${target.tenantId}','${target.worldId}','${target.timelineId}','${route.spaceId}','${live.principalId}',
      'retention-member','retention-persona','{}',ARRAY['runtime:world-author','runtime:world-inspect','runtime:world-command'],
      '${JSON.stringify(live.privacyCeiling)}',statement_timestamp())`);
  return live;
}

it("retires one expired physical branch as its system principal and keeps shared live history", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const world = await testWorld("fixture/reference");
    const p = await provisionTestWorld(fixture, world, "principal-branch-retention");
    const { target, route } = p.partition;
    const truth = truthOf(fixture);
    const live = await authorizeLiveAuthor(truth, p);
    const neighbor = await provisionTestWorld(
      fixture,
      await testWorld("fixture"),
      "retention-neighbor",
    );
    expect(neighbor.authorization.tenantId).not.toBe(target.tenantId);
    const neighborAuthor = await authorizeLiveAuthor(truth, neighbor);
    await withClient(fixture.environment, async (client) => {
      const artifacts = new PostgreSqlArtifactStore(client);
      const timelines = new PostgreSqlBranchTimelines(client, { artifacts, decodeResource });
      const forks = new PostgreSqlTimelineForks(client, { artifacts });
      const fork = (id: string, author = live) =>
        forks.fork(
          author,
          decodeForkRequest({
            version: 1,
            forkRequestId: id,
            tenantId: author.tenantId,
            worldId: author.worldId,
            parentTimelineId: author.timelineId,
          }),
        );
      const one = await fork("retention-one");
      const two = await fork("retention-two");
      expect(one.manifest.baseSnapshots.length).toBeGreaterThan(0);
      expect(two.manifest.baseSnapshots).toEqual(one.manifest.baseSnapshots);
      const branch = one.branchTimelineId;
      const scope = { ...target, timelineId: branch, partitionId: route.partitionId };
      const participant = constructTrustedExecutionContext({ ...live, timelineId: branch });
      await timelines.materialize(participant, scope);
      const advance = advanceCommand(
        world,
        "branch-retention-command",
        world.birth.state.simulationTime + world.behavior.policy.decisionIntervalMs,
        null,
      );
      const request = commandRequest(
        { ...p, partition: { ...p.partition, target: { ...target, timelineId: branch } } },
        { ...advance, target: { ...advance.target, timelineId: branch } },
      );
      expect(
        (
          await executeWorldCommand(request, {
            journal: new PostgreSqlWorldCommandJournal(client),
            behavior: p.behavior,
          })
        ).outcome,
      ).toBe("committed");

      const journal = (timeline: string) =>
        truth(`SELECT jsonb_build_object(
        'edges',(SELECT jsonb_agg(to_jsonb(e) ORDER BY edge_id) FROM clockgrove.graph_edges e WHERE timeline_id='${timeline}'),
        'events',(SELECT jsonb_agg(to_jsonb(e) ORDER BY event_id) FROM clockgrove.events e WHERE timeline_id='${timeline}'),
        'receipts',(SELECT jsonb_agg(to_jsonb(r) ORDER BY command_id) FROM clockgrove.command_receipts r WHERE target_address->>'timelineId'='${timeline}'),
        'decisions',(SELECT jsonb_agg(to_jsonb(d) ORDER BY authority_decision_id) FROM clockgrove.authority_decisions d WHERE timeline_id='${timeline}'),
        'snapshots',(SELECT jsonb_agg(to_jsonb(s) ORDER BY snapshot_id) FROM clockgrove.snapshots s WHERE timeline_id='${timeline}'),
        'state',(SELECT jsonb_agg(to_jsonb(s) ORDER BY partition_id) FROM clockgrove.partition_states s WHERE timeline_id='${timeline}'))`);
      const liveBefore = await journal(target.timelineId);
      const branchBefore = await journal(branch);
      expect(JSON.parse(branchBefore).events.length).toBeGreaterThan(0);
      await expect(timelines.archive(participant, branch)).rejects.toThrow();
      await truth(`UPDATE clockgrove.world_memberships SET grants = array_remove(grants, 'runtime:world-author')
        WHERE tenant_id='${target.tenantId}' AND membership_id='retention-member'`);
      await expect(timelines.archive(live, branch)).rejects.toMatchObject({
        name: "AuthorizationRefusedError",
      });
      await truth(`UPDATE clockgrove.world_memberships SET grants = array_append(grants, 'runtime:world-author')
        WHERE tenant_id='${target.tenantId}' AND membership_id='retention-member'`);
      await expect(
        withClientTransaction(client, { authorization: live }, () =>
          client.query(
            "UPDATE clockgrove.timelines SET state='archived' WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3",
            [target.tenantId, target.worldId, branch],
          ),
        ),
      ).rejects.toMatchObject({ code: "42501" });
      const archived = await timelines.archive(live, branch);
      expect(await timelines.archive(live, branch)).toBe(archived);
      expect(await timelines.retireNextArchived()).toBe(false);
      await expect(timelines.materialize(participant, scope)).rejects.toMatchObject({
        code: "branch_archived",
      });
      expect((await timelines.verifyReplay(live, scope, "exact")).verified).toBe(true);
      await expect(
        truth(`UPDATE clockgrove.timelines SET state='active' WHERE timeline_id='${branch}'`),
      ).rejects.toThrow();
      await expect(
        truth(
          `DELETE FROM clockgrove.snapshots WHERE snapshot_id='${one.manifest.baseSnapshots[0]!.snapshotId}'`,
        ),
      ).rejects.toThrow();
      const age = (interval: Parameters<typeof fixtureArchiveAgeSql>[1], id = branch) =>
        truth(`BEGIN; ${fixtureArchiveAgeSql(id, interval)} COMMIT`);
      await age("6 days 23 hours");
      expect(await timelines.retireNextArchived()).toBe(false);
      await age("8 days");
      const neighborBranch = async (id: string) => {
        const { branchTimelineId } = await fork(id, neighborAuthor);
        await timelines.archive(neighborAuthor, branchTimelineId);
        await age("7 days 1 minute", branchTimelineId);
        return branchTimelineId;
      };
      const exists = (id: string) =>
        truth(`SELECT EXISTS(SELECT 1 FROM clockgrove.timelines WHERE timeline_id='${id}')`);
      const firstNeighbor = await neighborBranch("retention-lock-neighbor");
      await withClient(fixture.environment, (locker) =>
        withClientTransaction(locker, { authorization: live }, async () => {
          const locked = await locker.query(
            "SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id=$1 AND timeline_id=$2 FOR UPDATE",
            [target.tenantId, branch],
          );
          expect(locked.rows).toHaveLength(1);
          expect(await timelines.retireNextArchived()).toBe(true);
          expect(await exists(firstNeighbor)).toBe("f");
          expect(await exists(branch)).toBe("t");
        }),
      );
      const secondNeighbor = await neighborBranch("retention-fault-neighbor");
      await expect(
        withClientTransaction(client, { authorization: live }, () =>
          client.query("SELECT clockgrove.retire_physical_branch($1,$2,$3)", [
            target.tenantId,
            target.worldId,
            branch,
          ]),
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await truth(`CREATE FUNCTION public.retention_fault() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'retention fixture abort' USING ERRCODE='ZR007'; END; $$;
        CREATE TRIGGER fixture_retention_fault BEFORE DELETE ON clockgrove.partition_states
        FOR EACH ROW EXECUTE FUNCTION public.retention_fault()`);
      await expect(timelines.retireNextArchived()).rejects.toMatchObject({ code: "ZR007" });
      expect(await exists(secondNeighbor)).toBe("t");
      expect(await timelines.retireNextArchived()).toBe(true);
      expect(await exists(secondNeighbor)).toBe("f");
      expect(await journal(branch)).toBe(branchBefore);
      await expect(timelines.retireNextArchived()).rejects.toMatchObject({ code: "ZR007" });
      expect(await journal(branch)).toBe(branchBefore);
      await truth("DROP TRIGGER fixture_retention_fault ON clockgrove.partition_states");
      await truth(`INSERT INTO clockgrove.inspector_accesses
        (tenant_id,principal_id,world_id,timeline_id,space_id,decision,reason_code,subject)
        VALUES ('${target.tenantId}','viewer','${target.worldId}','${branch}','${route.spaceId}','allow','served','journal')`);
      const retired = await Promise.all([
        timelines.retireNextArchived(),
        withClient(fixture.environment, (other) =>
          new PostgreSqlBranchTimelines(other, {
            artifacts: new PostgreSqlArtifactStore(other),
            decodeResource,
          }).retireNextArchived(),
        ),
      ]);
      expect(retired.toSorted()).toEqual([false, true]);
      expect(await timelines.retireNextArchived()).toBe(false);
      expect(
        await truth(`SELECT decision,space_id FROM clockgrove.inspector_accesses
        WHERE timeline_id='${branch}' AND principal_id='viewer' AND expires_at IS NULL`),
      ).toBe("allow|[redacted]");
      expect(JSON.parse(await journal(branch))).toEqual({
        edges: null,
        events: null,
        receipts: null,
        decisions: null,
        snapshots: null,
        state: null,
      });
      expect(
        await truth(`SELECT count(*) FROM clockgrove.timelines WHERE timeline_id='${branch}'`),
      ).toBe("0");
      expect(
        await truth(
          `SELECT count(*) FROM clockgrove.fork_manifests WHERE branch_timeline_id='${branch}'`,
        ),
      ).toBe("0");
      await expect(fork("retention-one")).rejects.toMatchObject({ code: "timeline_missing" });
      expect(await journal(target.timelineId)).toBe(liveBefore);
      expect(
        (
          await timelines.verifyReplay(
            live,
            { ...scope, timelineId: two.branchTimelineId },
            "exact",
          )
        ).verified,
      ).toBe(true);

      // A historical budget needs only a timeline. This exercises the incoming-FK savepoint
      // after the reaper has tentatively removed the physical manifest and journal.
      const historical = two.branchTimelineId;
      await truth(`INSERT INTO clockgrove.usage_budgets
        (tenant_id,world_id,timeline_id,space_id,scope,category,quantity,period,max_quantity,principal_id)
        VALUES ('${target.tenantId}','${target.worldId}','${historical}','${route.spaceId}',
          'world','model_call','calls','total',3,'${live.principalId}')`);
      const historicalEvidence = () =>
        truth(`SELECT jsonb_build_array(to_jsonb(b),to_jsonb(m))
        FROM clockgrove.usage_budgets b JOIN clockgrove.fork_manifests m
          ON (b.tenant_id,b.world_id,b.timeline_id)=(m.tenant_id,m.world_id,m.branch_timeline_id)
        WHERE b.timeline_id='${historical}'`);
      const held = await historicalEvidence();
      expect(JSON.parse(held)[0].max_quantity).toBe(3);
      await timelines.archive(live, historical);
      // statement_timestamp() stays fixed throughout DO. Both the claim and the retirement
      // therefore see equality at the seven-day boundary.
      await truth(`DO $$ BEGIN
        PERFORM set_config('app.tenant_id','${target.tenantId}',true);
        PERFORM set_config('app.principal_id','system:world:${target.worldId}',true);
        ${fixtureArchiveAgeSql(historical, "6 days 23:59:59.999999")}
        IF EXISTS (SELECT 1 FROM clockgrove.due_physical_branch_retirement() WHERE timeline_id='${historical}')
          OR clockgrove.retire_physical_branch('${target.tenantId}','${target.worldId}','${historical}') THEN
          RAISE EXCEPTION 'one microsecond before seven days is too early';
        END IF;
        ${fixtureArchiveAgeSql(historical, "7 days")}
        IF NOT EXISTS (SELECT 1 FROM clockgrove.due_physical_branch_retirement() WHERE timeline_id='${historical}')
          OR NOT clockgrove.retire_physical_branch('${target.tenantId}','${target.worldId}','${historical}') THEN
          RAISE EXCEPTION 'the exact seven-day deadline must be inclusive';
        END IF;
      END $$`);
      expect(await timelines.retireNextArchived()).toBe(false);
      expect(await historicalEvidence()).toBe(held);
      await expect(fork("retention-two")).rejects.toMatchObject({ code: "timeline_missing" });
      await expect(
        timelines.verifyReplay(live, { ...scope, timelineId: historical }, "exact"),
      ).rejects.toMatchObject({ code: "timeline_missing" });
    });
  });
});
