import {
  decodeCanonicalNode,
  decodeForkRequest,
  encodeCanonicalNode,
  executeWorldCommand,
  plainValue,
  readdressBranchDocument,
  readdressBranchState,
  verifyForkManifest,
} from "@clockgrove/application";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import type { WorldState } from "@clockgrove/domain";
import {
  canonicalBytes,
  type ScheduledItem,
  sha256Hex,
  type WorldScheduledPayload,
} from "@clockgrove/kernel";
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
  pureStep,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

type CapturedDocument = {
  readonly state: WorldState;
  readonly randomState: string;
  readonly schedulesHash: string;
};

type CapturedRows = {
  readonly state: {
    readonly document: unknown;
    readonly documentHash: string;
    readonly stateHash: string;
  };
  readonly pending: readonly { readonly item: unknown; readonly item_hash: string }[];
};

const decodeDocument = (node: unknown) => plainValue(decodeCanonicalNode(node)) as CapturedDocument;
const decodeItem = (node: unknown) =>
  plainValue(decodeCanonicalNode(node)) as ScheduledItem<WorldScheduledPayload>;
const hash = (value: unknown) => sha256Hex(canonicalBytes(value));

it("replays and installs the same branch-addressed cut with inherited schedule lineage", async () => {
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
                   ORDER BY s.due_at, s.priority, s.tie_break_key)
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
      const captured = JSON.parse(cutRows) as CapturedRows;
      const parentDocument = decodeDocument(captured.state.document);
      const branchState = { ...parentDocument.state, timelineId: scope.timelineId };
      const branchSchedules = captured.pending.map(({ item }) => ({
        ...decodeItem(item),
        timelineId: scope.timelineId,
      }));
      const branchDocument = {
        ...parentDocument,
        state: branchState,
        schedulesHash: hash(branchSchedules),
      };
      const branchHash = hash(branchState);
      expect(hash(parentDocument.state)).toBe(cutHash);
      expect(branchHash).not.toBe(cutHash);
      expect(forked.manifest.partitionHeads).toContainEqual(
        expect.objectContaining({
          partitionId: scope.partitionId,
          statePartitionId: parentDocument.state.partitionId,
          stateHash: cutHash,
          branchStateHash: branchHash,
        }),
      );
      expect(forked.manifest.scheduleHashes).toContainEqual(
        expect.objectContaining({
          partitionId: scope.partitionId,
          schedulesHash: parentDocument.schedulesHash,
          branchSchedulesHash: branchDocument.schedulesHash,
        }),
      );

      const parentScope = { ...target, partitionId: parentDocument.state.partitionId };
      const withExplicitParent = {
        ...parentDocument.state,
        spatialRegions:
          parentDocument.state.spatialRegions?.map((region) =>
            region.parent === undefined
              ? region
              : {
                  ...region,
                  parent: {
                    ...region.parent,
                    worldId: target.worldId,
                    timelineId: target.timelineId,
                  },
                },
          ) ?? [],
      };
      const localParent = readdressBranchState(
        withExplicitParent,
        parentScope,
        scope.timelineId,
      ).spatialRegions?.find((region) => region.regionId === "living-hall")?.parent;
      expect(localParent).toMatchObject({
        regionId: "hall-neighborhood",
        worldId: target.worldId,
        timelineId: scope.timelineId,
      });
      expect(
        withExplicitParent.spatialRegions.find((region) => region.regionId === "living-hall")
          ?.parent?.timelineId,
      ).toBe(target.timelineId);
      expect(() =>
        readdressBranchDocument(
          {
            state: parentDocument.state,
            schedules: branchSchedules,
            randomState: parentDocument.randomState,
          },
          parentScope,
          scope.timelineId,
        ),
      ).toThrow("branch refused: branch_base_mismatch");

      const timelines = new PostgreSqlBranchTimelines(client, { artifacts, decodeResource });
      const pinned = forked.manifest.baseSnapshots.find(
        (ref) => ref.partitionId === route.partitionId,
      )!;
      const exact = await timelines.verifyReplay(context, scope, "exact");
      expect(exact).toMatchObject({
        verified: true,
        expectedHeadHash: branchHash,
        replay: {
          start: pinned.snapshotId,
          stateHash: branchHash,
          state: { simulationTime: start + interval, timelineId: scope.timelineId },
        },
        checkpoints: [],
      });
      const diagnostic = await timelines.verifyReplay(context, scope, "diagnostic");
      expect(diagnostic.checkpoints).toEqual(
        [
          ["base_snapshot", cutHash],
          ["manifest_head", cutHash],
          ["branch_base", branchHash],
          ["branch_head", branchHash],
        ].map(([kind, digest]) => ({
          kind,
          coveredPartitionSequence: BigInt(pinned.coveredPartitionSequence),
          expected: digest,
          replayed: digest,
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
      const copied = JSON.parse(await physicalRows(scope.timelineId)) as CapturedRows;
      expect(copied).toEqual({
        ...captured,
        state: {
          ...captured.state,
          document: encodeCanonicalNode(branchDocument),
          documentHash: hash(branchDocument),
          stateHash: branchHash,
        },
        pending: captured.pending.map((row, index) => ({
          ...row,
          item: encodeCanonicalNode(branchSchedules[index]!),
          item_hash: hash(branchSchedules[index]),
        })),
      });
      expect(await timelines.verifyReplay(context, scope, "exact")).toEqual(exact);
      const document = decodeDocument(copied.state.document);
      const weather = advanceCommand(world, "branch-physical-proof", start, null);
      const step = pureStep(
        world,
        {
          state: document.state,
          schedules: copied.pending.map(({ item }) => decodeItem(item)),
          random: document.randomState,
        },
        {
          ...weather,
          target: { ...weather.target, timelineId: scope.timelineId },
          type: "world.weather.set",
          payload: { schemaVersion: 2, rainIntensity: 3500 },
        },
      );
      expect(step.state.weather.rainIntensity).toBe(3500);
      expect(step.state.timelineId).toBe(scope.timelineId);
      expect(step.state.entities.map((entity) => entity.objectId)).toEqual(
        parentDocument.state.entities.map((entity) => entity.objectId),
      );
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
      const incompleteHead = incomplete.manifest.partitionHeads.find(
        ({ partitionId }) => partitionId === incompleteScope.partitionId,
      );
      expect(incompleteHead?.stateHash).toBe(await liveHash());
      expect(await timelines.verifyReplay(context, incompleteScope, "exact")).toMatchObject({
        verified: true,
        expectedHeadHash: incompleteHead?.branchStateHash,
        replay: { state: { timelineId: incompleteScope.timelineId } },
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
