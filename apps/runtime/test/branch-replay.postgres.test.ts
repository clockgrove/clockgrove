import {
  decodeForkRequest,
  executeWorldCommand,
  verifyForkManifest,
} from "@clockgrove/application";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  PostgreSqlArtifactStore,
  PostgreSqlBranchTimelines,
  PostgreSqlSnapshotStore,
  PostgreSqlTimelineForks,
  PostgreSqlWorldCommandJournal,
  PostgreSqlWorldOwnerReader,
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
  provisionTestWorld,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

it("replays an untouched branch and copies its pinned state and schedule origins once", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const world = await testWorld("fixture/reference");
    const provisioned = await provisionTestWorld(fixture, world, "principal-branch-replay");
    const { target, route } = provisioned.partition;
    const context = constructTrustedExecutionContext({
      ...testPlayerCaller,
      ...target,
      version: 1,
      principalId: provisioned.authorization.principalId,
      worldMembershipId: "branch-replay-membership",
      spaceId: route.spaceId,
      roles: [],
      grants: ["runtime:world-author", "runtime:world-inspect"],
      privacyCeiling: { version: 1, allowedCategories: ["public_scene", "private_cognition"] },
      correlationId: "branch-replay-correlation",
      requestId: "branch-replay-fork",
      codeVersion: "test",
      protocolVersion: 1,
    });
    const truth = truthOf(fixture);
    const liveHash = () =>
      truth(
        `SELECT state_hash FROM clockgrove.partition_states
          WHERE timeline_id = '${target.timelineId}' AND partition_id = '${route.partitionId}'`,
      );
    const physicalRows = (timelineId: string) =>
      truth(
        `SELECT jsonb_build_object(
            'state', jsonb_build_object('revision', state.revision, 'head', state.covered_head_sequence,
                'time', state.simulation_time, 'document', state.document,
                'documentHash', state.document_hash, 'stateHash', state.state_hash),
            'headSequence', head.head_sequence,
            'routingEpoch', head.routing_epoch,
            'streamId', stream.stream_id,
            'streamSequence', stream.current_sequence,
            'pending', (SELECT jsonb_agg(
                 to_jsonb(s) - '{tenant_id,world_id,timeline_id,created_at,updated_at}'::text[]
                   ORDER BY s.schedule_id, s.idempotency_key)
               FROM clockgrove.partition_schedules AS s
              WHERE s.timeline_id = state.timeline_id AND s.partition_id = state.partition_id
                AND s.status = 'pending'))
           FROM clockgrove.partition_states AS state
           JOIN clockgrove.timeline_partitions AS head USING (tenant_id, world_id, timeline_id, partition_id, space_id)
           JOIN clockgrove.streams AS stream USING (tenant_id, world_id, timeline_id, partition_id, space_id)
          WHERE state.timeline_id = '${timelineId}' AND state.partition_id = '${route.partitionId}'`,
      );
    await withClient(fixture.environment, async (client) => {
      const journal = new PostgreSqlWorldCommandJournal(client);
      const advance = (
        key: string,
        time: bigint,
        budget?: { maxInputs: number; maxEvents: number },
      ) =>
        executeWorldCommand(
          commandRequest(provisioned, advanceCommand(world, key, time, null, budget)),
          { journal, behavior: provisioned.behavior },
        );
      const start = world.birth.state.simulationTime;
      const interval = world.behavior.policy.decisionIntervalMs;
      expect((await advance("branch-before-fork", start + interval)).outcome).toBe("committed");
      const cutHash = await liveHash();
      const cutRows = await physicalRows(target.timelineId);
      const artifacts = new PostgreSqlArtifactStore(client);
      const forks = new PostgreSqlTimelineForks(client, { artifacts });
      const fork = (forkRequestId: string) =>
        forks.fork(
          context,
          decodeForkRequest({
            version: 1,
            forkRequestId,
            tenantId: target.tenantId,
            worldId: target.worldId,
            parentTimelineId: target.timelineId,
          }),
        );
      const forked = await fork("branch-replay-fork");
      expect((await advance("branch-after-fork", start + 2n * interval)).outcome).toBe("committed");
      const currentHash = await liveHash();
      const currentRows = await physicalRows(target.timelineId);
      expect(currentHash).not.toBe(cutHash);

      const scope = {
        ...target,
        timelineId: forked.branchTimelineId,
        partitionId: route.partitionId,
      };
      const timelines = new PostgreSqlBranchTimelines(client, { artifacts, decodeResource });
      const pinned = forked.manifest.baseSnapshots.find(
        (ref) => ref.partitionId === route.partitionId,
      )!;
      const exact = await timelines.verifyReplay(context, scope, "exact");
      expect(exact).toMatchObject({
        verified: true,
        expectedHeadHash: cutHash,
        replay: {
          start: pinned.snapshotId,
          stateHash: cutHash,
          state: { simulationTime: start + interval },
        },
        checkpoints: [],
      });
      const diagnostic = await timelines.verifyReplay(context, scope, "diagnostic");
      expect(diagnostic.checkpoints).toEqual(
        ["base_snapshot", "manifest_head", "branch_head"].map((kind) => ({
          kind,
          coveredPartitionSequence: BigInt(pinned.coveredPartitionSequence),
          expected: cutHash,
          replayed: cutHash,
        })),
      );
      expect(diagnostic.verified).toBe(true);
      expect(() =>
        verifyForkManifest(
          { ...forked, manifest: { ...forked.manifest, forkSimulationTime: "0" } },
          scope,
        ),
      ).toThrow("branch refused: manifest_hash_mismatch");
      await expect(
        timelines.verifyReplay(
          constructTrustedExecutionContext({ ...context, grants: ["runtime:world-command"] }),
          scope,
          "exact",
        ),
      ).rejects.toMatchObject({ name: "AuthorizationRefusedError" });
      await expect(timelines.materialize(context, scope)).rejects.toMatchObject({
        name: "AuthorizationRefusedError",
      });
      const partitions = () =>
        truth(
          `SELECT count(*) FROM clockgrove.timeline_partitions WHERE timeline_id = '${scope.timelineId}'`,
        );
      expect(await partitions()).toBe("0");
      expect(await physicalRows(target.timelineId)).toBe(currentRows);

      const writer = constructTrustedExecutionContext({
        ...context,
        grants: ["runtime:world-command"],
        privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
      });
      const origins = forked.manifest.scheduleHashes.find(
        (entry) => entry.partitionId === scope.partitionId,
      )?.origins;
      expect(origins?.length).toBeGreaterThan(0);

      const [first, second] = await Promise.all([
        timelines.materialize(writer, scope),
        withClient(fixture.environment, (other) =>
          new PostgreSqlBranchTimelines(other, {
            artifacts: new PostgreSqlArtifactStore(other),
            decodeResource,
          }).materialize(writer, scope),
        ),
      ]);
      expect(first).toEqual({ ...route, routingEpoch: 0n });
      expect(second).toEqual(first);
      expect(await partitions()).toBe("1");
      expect(await physicalRows(scope.timelineId)).toBe(cutRows);
      expect(await physicalRows(target.timelineId)).toBe(currentRows);
      expect(
        await truth(
          `SELECT (SELECT count(*) FROM clockgrove.events WHERE timeline_id = '${scope.timelineId}') ||
                  '/' || (SELECT count(*) FROM clockgrove.partition_cognition WHERE timeline_id = '${scope.timelineId}')`,
        ),
      ).toBe("0/0");
      expect(
        await new PostgreSqlWorldOwnerReader(client).autonomousAuthorization({
          ...scope,
          spaceId: route.spaceId,
        }),
      ).toBeUndefined();
      const due = await new PostgreSqlSnapshotStore(client).duePartitions(
        1n,
        2 * forked.manifest.partitionHeads.length,
      );
      expect(due.some((entry) => entry.scope.timelineId === scope.timelineId)).toBe(false);

      await truth(
        `UPDATE clockgrove.timelines SET state = 'archived' WHERE timeline_id = '${scope.timelineId}'`,
      );
      await expect(timelines.materialize(writer, scope)).rejects.toMatchObject({
        code: "branch_archived",
      });
      expect((await timelines.verifyReplay(context, scope, "exact")).verified).toBe(true);

      // The open continuation cannot be snapshotted. Its fork still reads from the earlier
      // snapshot plus live events, but has no resumable queue to install for a first write.
      expect(
        await advance("branch-open-continuation", start + 10n * interval, {
          maxInputs: 1,
          maxEvents: 256,
        }),
      ).toMatchObject({ outcome: "committed", value: { complete: false } });
      const incomplete = await fork("branch-incomplete-fork");
      const incompleteScope = { ...scope, timelineId: incomplete.branchTimelineId };
      expect(await timelines.verifyReplay(context, incompleteScope, "exact")).toMatchObject({
        verified: true,
        expectedHeadHash: await liveHash(),
      });
      await expect(timelines.materialize(writer, incompleteScope)).rejects.toMatchObject({
        code: "branch_base_incomplete",
      });
      expect(
        await truth(
          `SELECT count(*) FROM clockgrove.timeline_partitions WHERE timeline_id = '${incompleteScope.timelineId}'`,
        ),
      ).toBe("0");
    });
  });
});
