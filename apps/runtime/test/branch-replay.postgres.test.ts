import {
  decodeForkRequest,
  executeWorldCommand,
  verifyForkManifest,
} from "@clockgrove/application";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  PostgreSqlArtifactStore,
  PostgreSqlBranchTimelines,
  PostgreSqlTimelineForks,
  PostgreSqlWorldCommandJournal,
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

it("replays an untouched branch at its pinned fork cut after live advances", async () => {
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
    await withClient(fixture.environment, async (client) => {
      const journal = new PostgreSqlWorldCommandJournal(client);
      const advance = async (key: string, time: bigint) =>
        expect(
          (
            await executeWorldCommand(
              commandRequest(provisioned, advanceCommand(world, key, time, null)),
              { journal, behavior: provisioned.behavior },
            )
          ).outcome,
        ).toBe("committed");
      const start = world.birth.state.simulationTime;
      const interval = world.behavior.policy.decisionIntervalMs;
      await advance("branch-before-fork", start + interval);
      const cutHash = await liveHash();
      const artifacts = new PostgreSqlArtifactStore(client);
      const forked = await new PostgreSqlTimelineForks(client, { artifacts }).fork(
        context,
        decodeForkRequest({
          version: 1,
          forkRequestId: "branch-replay-fork",
          tenantId: target.tenantId,
          worldId: target.worldId,
          parentTimelineId: target.timelineId,
        }),
      );
      await advance("branch-after-fork", start + 2n * interval);
      const currentHash = await liveHash();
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
      expect(
        await truth(
          `SELECT count(*) FROM clockgrove.timeline_partitions WHERE timeline_id = '${scope.timelineId}'`,
        ),
      ).toBe("0");
      expect(await liveHash()).toBe(currentHash);
    });
  });
});
