import {
  decodeForkRequest,
  executeWorldCommand,
  perceptionPolicyOf,
  rebuildActorCognition,
  recordWorldPerceptions,
  relationshipPolicyOf,
} from "@clockgrove/application";
import { decodeOpaqueId, type RelationshipRevisedPayload } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  PostgreSqlArtifactStore,
  PostgreSqlBranchTimelines,
  PostgreSqlTimelineForks,
  PostgreSqlWorldCommandJournal,
  PostgreSqlWorldOwnerReader,
} from "@clockgrove/persistence";
import { decodeResource, type ValidatedWorldPack } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { applyMigrations, withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { perceptionReplayPorts } from "../src/perceptions.js";
import { recordCommittedRuleFirings } from "../src/rule-firings.js";
import { trustedTestContext } from "./trusted-context.js";
import {
  advanceCommand,
  commandRequest,
  type DatabaseFixture,
  provisionTestWorld,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

it("freezes a dead owner's inherited ties before branch decay and rebuilds the same revisions", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const world = await testWorld("fixture/reference");
    const provisioned = await provisionTestWorld(fixture, world, "principal-branch-death");
    const { target, route } = provisioned.partition;
    const live = target.timelineId;
    const keeper = "fixture.keeper";
    const sql = truthOf(fixture);
    const json = async (query: string) => JSON.parse(await sql(query));
    const context = constructTrustedExecutionContext({
      ...trustedTestContext(),
      ...target,
      principalId: provisioned.authorization.principalId,
      worldMembershipId: "branch-death-member",
      personaId: "branch-death-persona",
      spaceId: route.spaceId,
      grants: ["runtime:world-author", "runtime:world-command"],
      privacyCeiling: {
        version: 1,
        allowedCategories: ["public_scene", "private_cognition"],
      },
    });
    await sql(`INSERT INTO clockgrove.world_memberships
      (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
      VALUES ('${target.tenantId}','${target.worldId}','${live}','${route.spaceId}','${context.principalId}',
      '${context.worldMembershipId}','${context.personaId}','{}',ARRAY['runtime:world-author','runtime:world-command','runtime:world-inspect','runtime:world-observe'],
      '${JSON.stringify(context.privacyCeiling)}',statement_timestamp())`);
    const resources = (world.source.manifest as ValidatedWorldPack).policies.map((entry) => ({
      ...entry,
      value: decodeResource(world.source.resources[entry.path]!, entry.path),
    }));
    const policy = perceptionPolicyOf(resources)!;
    const relationships = relationshipPolicyOf(resources)!;
    const budget = { maxInputs: 1024, maxEvents: 4096 };
    const cursor = (timeline: string) =>
      sql(
        `SELECT covered_sequence FROM clockgrove.perception_cursors WHERE timeline_id='${timeline}'`,
      );
    const system = {
      ...context,
      principalId: decodeOpaqueId(`system:world:${target.worldId}`, "PrincipalId"),
    };
    const outgoing = async (timelineId: string) =>
      (await json(`SELECT coalesce(json_agg(payload ORDER BY relationship_id),'[]') FROM clockgrove.actor_relationships
        WHERE timeline_id='${timelineId}' AND actor_id='${keeper}'`)) as RelationshipRevisedPayload[];
    await withClient(fixture.environment, async (client) => {
      const artifacts = new PostgreSqlArtifactStore(client);
      const journal = new PostgreSqlWorldCommandJournal(client);
      const disabledRules = {
        submit: () => Promise.reject(new Error("disabled rules cannot submit")),
      };
      const execute = async (
        timelineId: typeof live,
        command: ReturnType<typeof advanceCommand>,
        perceive = true,
      ) => {
        const scope = { ...target, timelineId, partitionId: route.partitionId };
        const hydrated = await new PostgreSqlWorldOwnerReader(client).hydrate(
          provisioned.authorization,
          { ...scope, spaceId: route.spaceId },
        );
        const result = await executeWorldCommand(
          commandRequest(
            {
              ...provisioned,
              partition: { ...provisioned.partition, target: scope, route: hydrated },
            },
            {
              ...command,
              target: { ...command.target, timelineId },
            },
          ),
          { journal, behavior: provisioned.behavior },
        );
        expect(result.outcome).toBe("committed");
        const { partitionSequence } = result.events.at(-1)!;
        expect(
          await recordCommittedRuleFirings(
            client,
            artifacts,
            { scope, partitionSequence },
            disabledRules,
            false,
          ),
        ).toMatchObject({ continue: false });
        if (perceive) {
          let trailing = true;
          while (trailing)
            trailing = (
              await recordWorldPerceptions(
                system,
                scope,
                policy,
                undefined,
                perceptionReplayPorts(client, artifacts, system),
                { relationships },
              )
            ).trailing;
        }
        return result;
      };
      const revision = BigInt(
        await sql(`SELECT revision FROM clockgrove.partition_states WHERE timeline_id='${live}'`),
      );
      await execute(live, {
        ...advanceCommand(world, "visit-keeper", 0n, revision),
        type: "movement.start",
        payload: {
          schemaVersion: 1,
          objectId: "fixture.companion",
          destination: {
            kind: "pose",
            pose: { coordinates: [15000n, 8000n], frameId: "frame-grove", frameVersion: 1 },
          },
          unitsPerSecond: 1000n,
        },
      });
      const beforeDeath = await outgoing(live);
      expect(beforeDeath.length).toBeGreaterThan(0);
      const cut = await cursor(live);
      const death = await execute(
        live,
        advanceCommand(world, "death", 10800000000n, null, budget),
        false,
      );
      const deathId = death.events.find(
        (event) =>
          event.type === "lifecycle.died" &&
          (event.payload as { lifecycleActorId?: string }).lifecycleActorId === keeper,
      )!.eventId;
      const fork = await new PostgreSqlTimelineForks(client, { artifacts }).fork(
        context,
        decodeForkRequest({
          version: 1,
          forkRequestId: "lagging-death",
          tenantId: target.tenantId,
          worldId: target.worldId,
          parentTimelineId: live,
        }),
      );
      expect(fork.manifest.perceptionCursors[0]!.coveredSequence).toBe(cut);
      const branch = fork.branchTimelineId;
      const scope = { ...target, timelineId: branch, partitionId: route.partitionId };
      await sql(
        `INSERT INTO clockgrove.world_memberships SELECT (jsonb_populate_record(m,jsonb_build_object('timeline_id','${branch}'))).* FROM clockgrove.world_memberships m WHERE timeline_id='${live}'`,
      );
      await new PostgreSqlBranchTimelines(client, { artifacts, decodeResource }).materialize(
        constructTrustedExecutionContext({ ...context, timelineId: branch }),
        scope,
      );
      await execute(branch, advanceCommand(world, "after-death", 10800000001n, null, budget));
      const frozen = await outgoing(branch);
      expect(frozen.map((edge) => [edge.relationshipId, edge.cause, edge.simulationTime])).toEqual(
        beforeDeath.map((edge) => [edge.relationshipId, "owner-death", 10800000000]),
      );
      expect(frozen.map(({ provenance }) => provenance.sources.map(({ id }) => id))).toEqual(
        frozen.map(() => [deathId]),
      );
      await execute(branch, advanceCommand(world, "later-death", 11500000000n, null, budget));
      expect(await outgoing(branch)).toEqual(frozen);
      const rebuilt = await rebuildActorCognition(
        system,
        scope,
        policy,
        keeper,
        BigInt(await cursor(branch)),
        perceptionReplayPorts(client, artifacts, system),
        undefined,
        relationships,
      );
      const terminal = rebuilt.drafts.filter(({ payload }) => payload.cause === "owner-death");
      expect(terminal.map(({ payload }) => payload)).toEqual(frozen);
    });
  });
});
