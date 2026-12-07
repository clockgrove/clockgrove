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
import { decodeOpaqueId } from "@clockgrove/contracts";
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
import { recordCommittedRuleFirings } from "../src/rule-firings.js";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import { testPlayerCaller } from "./trusted-context.js";
import {
  advanceCommand,
  commandRequest,
  type DatabaseFixture,
  kernelModel,
  provisionTestWorld,
  publicState,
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
      personaId: "branch-replay-persona",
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
    await truth(`INSERT INTO clockgrove.world_memberships (
      tenant_id, world_id, timeline_id, space_id, principal_id, membership_id, persona_id,
      roles, grants, privacy_ceiling, committed_at
    ) VALUES ('${target.tenantId}', '${target.worldId}', '${target.timelineId}', '${route.spaceId}',
      '${context.principalId}', '${context.worldMembershipId}', '${context.personaId}', '{}',
      ARRAY['runtime:world-author', 'runtime:world-inspect', 'runtime:world-command'],
      '${JSON.stringify(context.privacyCeiling)}', statement_timestamp())`);
    const liveHash = () =>
      truth(
        `SELECT state_hash FROM clockgrove.partition_states
          WHERE timeline_id = '${target.timelineId}' AND partition_id = '${route.partitionId}'`,
      );
    const liveJournal = () =>
      truth(`SELECT jsonb_build_object(
      'events', (SELECT jsonb_agg(to_jsonb(event) ORDER BY event.event_id) FROM clockgrove.events AS event
                 WHERE event.tenant_id = '${target.tenantId}' AND event.timeline_id = '${target.timelineId}'),
      'receipts', (SELECT jsonb_agg(to_jsonb(receipt) ORDER BY receipt.command_id) FROM clockgrove.command_receipts AS receipt
                 WHERE receipt.tenant_id = '${target.tenantId}' AND receipt.target_address->>'timelineId' = '${target.timelineId}'))`);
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
      const beforeFork = await advance("branch-before-fork", start + interval);
      expect(beforeFork.outcome).toBe("committed");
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
      // A kernel transition committed before its rule pass completes has no settled evaluator cut.
      const unsettled = await fork("branch-unsettled-rules");
      expect(unsettled.manifest.ruleBaseline?.incomplete).toContain(route.partitionId);
      const unsettledScope = {
        ...target,
        partitionId: route.partitionId,
        timelineId: unsettled.branchTimelineId,
      };
      const unsettledWriter = constructTrustedExecutionContext({
        ...context,
        timelineId: unsettled.branchTimelineId,
        grants: ["runtime:world-command"],
      });
      await expect(
        new PostgreSqlBranchTimelines(client, { artifacts, decodeResource }).materialize(
          unsettledWriter,
          unsettledScope,
        ),
      ).rejects.toMatchObject({ code: "branch_base_incomplete" });
      expect(
        await truth(
          `SELECT count(*) FROM clockgrove.timeline_partitions WHERE timeline_id='${unsettled.branchTimelineId}'`,
        ),
      ).toBe("0");
      const ruleOwner = {
        submit: async () => {
          throw new Error("host-disabled rules cannot submit");
        },
      };
      const last = beforeFork.events.at(-1)!;
      while (
        (
          await recordCommittedRuleFirings(
            client,
            artifacts,
            { scope: last, partitionSequence: last.partitionSequence },
            ruleOwner,
            false,
          )
        ).continue
      ) {
        // Drain the live rule cursor before taking the writable cut.
      }
      const cutHash = await liveHash();
      const cutRows = await physicalRows(target.timelineId);
      const owner = new PostgreSqlWorldOwnerReader(client);
      const liveScope = { ...target, spaceId: route.spaceId };
      const forkClock = (await owner.hydrate(provisioned.authorization, liveScope)).clockPolicy;
      const forked = await fork("branch-replay-fork");
      const comparison = await fork("branch-independent-reference");
      const receiptRows = () =>
        truth(`SELECT jsonb_agg(to_jsonb(r) ORDER BY r.command_id)
        FROM clockgrove.fork_manifests m JOIN clockgrove.command_receipts r USING (tenant_id,command_id)
        WHERE m.tenant_id='${target.tenantId}' AND m.fork_request_id='branch-independent-reference'`);
      const forkReceipts = await receiptRows();
      expect(JSON.parse(forkReceipts)).toHaveLength(1);
      expect(JSON.parse(forkReceipts)[0].status).toBe("committed");
      expect((await fork("branch-independent-reference")).branchTimelineId).toBe(
        comparison.branchTimelineId,
      );
      expect(await receiptRows()).toBe(forkReceipts);
      const liveCommand = advanceCommand(world, "branch-after-fork", start + 2n * interval, null);
      const liveResult = await advance("branch-after-fork", start + 2n * interval);
      expect(liveResult.outcome).toBe("committed");
      const currentHash = await liveHash();
      const currentRows = await physicalRows(target.timelineId);
      const liveEvidence = await liveJournal();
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
        timelineId: scope.timelineId,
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
      expect(forkClock).toBeDefined();
      expect(
        (
          await owner.hydrate(provisioned.authorization, {
            ...liveScope,
            timelineId: scope.timelineId,
          })
        ).clockPolicy,
      ).toEqual(forkClock);
      const branchClock = () =>
        owner.clockOwner({ ...liveScope, timelineId: scope.timelineId }, undefined, {
          executionEnabled: true,
        });
      const initialClock = await branchClock();
      expect(initialClock).toBeDefined();
      expect(initialClock?.unsettledRuleHead).toBeUndefined();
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
      const changeWeather = {
        ...weather,
        target: { ...weather.target, timelineId: scope.timelineId },
        type: "world.weather.set",
        payload: { schemaVersion: 2, rainIntensity: 3500 },
      };
      const step = pureStep(
        world,
        {
          state: document.state,
          schedules: copied.pending.map(({ item }) => decodeItem(item)),
          random: document.randomState,
        },
        changeWeather,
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
      const branch = {
        ...provisioned,
        partition: {
          ...provisioned.partition,
          target: { ...target, timelineId: scope.timelineId },
        },
      };
      const admitted = await executeWorldCommand(commandRequest(branch, changeWeather), {
        journal,
        behavior: provisioned.behavior,
      });
      expect(admitted.outcome).toBe("committed");
      expect((await branchClock())?.unsettledRuleHead).toBe(
        admitted.events.at(-1)!.partitionSequence,
      );
      const branchHeadHash = hash(step.state);
      for (const mode of ["exact", "diagnostic"] as const) {
        expect(await timelines.verifyReplay(context, scope, mode)).toMatchObject({
          verified: true,
          expectedHeadHash: branchHeadHash,
        });
      }
      expect(await physicalRows(target.timelineId)).toBe(currentRows);

      expect(
        await new PostgreSqlWorldOwnerReader(client).autonomousAuthorization({
          ...scope,
          spaceId: route.spaceId,
        }),
      ).toMatchObject({ principalId: `system:world:${scope.worldId}` });
      const notifications: Array<{ kind: string | undefined; actorWork: boolean }> = [];
      const branchOwner = new PostgreSqlCommandOwner(client, undefined, {
        async notify(result, _continuation, timelineKind) {
          notifications.push({
            kind: timelineKind,
            actorWork:
              result.perceptions !== undefined || result.consolidationCadence !== undefined,
          });
        },
      });
      const retryKinds: (string | undefined)[] = [];
      const retried = await executeWorldCommand(commandRequest(branch, changeWeather), {
        journal: new PostgreSqlWorldCommandJournal(client, {
          async notify(_result, _continuation, timelineKind) {
            retryKinds.push(timelineKind);
          },
        }),
        behavior: provisioned.behavior,
      });
      expect(retried).toEqual(admitted);
      expect(retryKinds).toEqual(["branch"]);
      const advanced = await branchOwner.advanceBy(
        { ...liveScope, timelineId: scope.timelineId },
        { throughMs: start + interval * 2n },
      );
      expect(advanced.complete).toBe(true);
      expect(advanced.simulationTime).toBe(start + interval * 2n);
      expect(notifications.length).toBeGreaterThan(0);
      for (const notice of notifications)
        expect(notice).toEqual({ kind: "branch", actorWork: false });
      expect(
        await truth(`SELECT
          (SELECT count(*) FROM clockgrove.cognitive_events WHERE timeline_id = '${scope.timelineId}') +
          (SELECT count(*) FROM clockgrove.partition_cognition WHERE timeline_id = '${scope.timelineId}') +
          (SELECT count(*) FROM clockgrove.decision_cognition_reads WHERE timeline_id = '${scope.timelineId}')`),
      ).toBe("0");
      expect((await timelines.verifyReplay(context, scope, "exact")).verified).toBe(true);
      expect(await physicalRows(target.timelineId)).toBe(currentRows);
      expect(await liveJournal()).toBe(liveEvidence);
      const due = await new PostgreSqlSnapshotStore(client).duePartitions(
        1n,
        2 * forked.manifest.partitionHeads.length,
      );
      expect(due.some((entry) => entry.scope.timelineId === scope.timelineId)).toBe(false);

      await truth(
        `UPDATE clockgrove.timelines SET state = 'archived' WHERE timeline_id = '${scope.timelineId}'`,
      );
      expect(
        await owner.autonomousAuthorization({ ...liveScope, timelineId: scope.timelineId }),
      ).toBeUndefined();
      await expect(timelines.materialize(writer, scope)).rejects.toMatchObject({
        code: "branch_archived",
      });
      expect((await timelines.verifyReplay(context, scope, "exact")).verified).toBe(true);

      // Both reference runs start at pack birth, run the pre-fork input themselves and never
      // read the fork manifest, branch snapshots, or results to construct an expected value.
      const parentModel = kernelModel(world);
      pureStep(
        world,
        parentModel,
        advanceCommand(world, "branch-before-fork", start + interval, null),
      );
      expect(hash(publicState(parentModel.state))).toBe(cutHash);
      const comparisonScope = { ...scope, timelineId: comparison.branchTimelineId };
      const branchModel = {
        state: { ...publicState(parentModel.state), timelineId: comparison.branchTimelineId },
        schedules: parentModel.schedules.map((item) => ({
          ...item,
          timelineId: comparison.branchTimelineId,
        })),
        random: parentModel.random,
      };
      const compareStep = async (
        model: typeof parentModel,
        command: typeof liveCommand,
        committed: typeof liveResult,
      ) => {
        const expected = pureStep(world, model, command);
        expect(expected.events.length).toBeGreaterThan(0);
        expect(
          committed.events.map((event) =>
            canonicalBytes(
              decodeCanonicalNode((event.payload as { kernelEvent: unknown }).kernelEvent),
            ),
          ),
        ).toEqual(expected.events.map((event) => canonicalBytes(event)));
        const rows = JSON.parse(await physicalRows(command.target.timelineId)) as CapturedRows;
        expect(rows.state.stateHash).toBe(hash(publicState(model.state)));
        expect(decodeDocument(rows.state.document).randomState).toBe(model.random);
        expect(rows.pending.map(({ item }) => decodeItem(item))).toEqual(model.schedules);
      };
      await compareStep(parentModel, liveCommand, liveResult);
      await timelines.materialize(
        constructTrustedExecutionContext({ ...writer, timelineId: comparison.branchTimelineId }),
        comparisonScope,
      );
      const branchPartition = {
        ...provisioned,
        partition: {
          ...provisioned.partition,
          target: { ...target, timelineId: comparison.branchTimelineId },
        },
      };
      const branchAdvance = advanceCommand(
        world,
        "independent-advance",
        start + 3n * interval,
        null,
      );
      for (const input of [
        { ...changeWeather, commandId: decodeOpaqueId("independent-weather", "CommandId") },
        branchAdvance,
      ]) {
        const command = {
          ...input,
          target: { ...input.target, timelineId: comparison.branchTimelineId },
        };
        const result = await executeWorldCommand(commandRequest(branchPartition, command), {
          journal,
          behavior: provisioned.behavior,
        });
        expect(result.outcome).toBe("committed");
        await compareStep(branchModel, command, result);
      }
      expect(branchModel.state.simulationTime).not.toBe(parentModel.state.simulationTime);
      expect(await physicalRows(target.timelineId)).toBe(currentRows);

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
      await expect(
        timelines.materialize(
          constructTrustedExecutionContext({ ...writer, timelineId: incompleteScope.timelineId }),
          incompleteScope,
        ),
      ).rejects.toMatchObject({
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
