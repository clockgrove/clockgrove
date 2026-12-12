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
  type PostgreSqlClient,
  PostgreSqlTimelineForks,
  PostgreSqlWorldCommandJournal,
  PostgreSqlWorldOwnerReader,
} from "@clockgrove/persistence";
import { decodeResource, type ValidatedWorldPack } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { applyMigrations, withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { rewriteFixture } from "../local/showcase.js";
import { perceptionReplayPorts } from "../src/perceptions.js";
import { recordCommittedRuleFirings as recordRules } from "../src/rule-firings.js";
import { seedProvisioningBirth } from "../src/workflows.js";
import { trustedTestContext } from "./trusted-context.js";
import {
  advanceCommand,
  commandRequest,
  type DatabaseFixture,
  packArtifact,
  packWorld,
  provisionTestWorld,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

it("freezes inherited owners across recovery pages and preserves historical replay cutoffs", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const baseWorld = await testWorld("fixture/reference");
    // Delay the second death across the existing 2,000-event recovery boundary; retain positive
    // outgoing ties so a decay beyond that death cannot hide behind an already-zero magnitude.
    const source = rewriteFixture(
      { ...baseWorld.source, dependencyArtifacts: [] },
      {
        base: "fixture/reference",
        rewrites: {
          "actors/companion.json": (resource) => {
            const actor = resource as { lifecycle: object };
            return { ...actor, lifecycle: { ...actor.lifecycle, bornAt: 1728000000n } };
          },
          "policies/relationship.json": (resource) => {
            const policy = resource as { types: Record<string, object> };
            return {
              ...policy,
              types: Object.fromEntries(
                Object.entries(policy.types).map(([type, value]) => [type, { ...value, decay: 1 }]),
              ),
            };
          },
        },
      },
    );
    const seeded = await seedProvisioningBirth((await packArtifact(source)).artifact, source);
    const actual = !seeded.ok && /actual ([0-9a-f]{64})/.exec(seeded.refusal.message)?.[1];
    if (actual) source.manifest.expectedSeedProjectionHash = actual;
    const packed = await packWorld(source);
    if (packed.behavior === null) throw new Error("fixture requires behavior");
    const world = { ...packed, behavior: packed.behavior };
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
    const outgoing = async (timelineId: string, actorId = keeper) =>
      (await json(`SELECT coalesce(json_agg(payload ORDER BY relationship_id),'[]') FROM clockgrove.actor_relationships
        WHERE timeline_id='${timelineId}' AND actor_id='${actorId}'`)) as RelationshipRevisedPayload[];
    await withClient(fixture.environment, async (client) => {
      const artifacts = new PostgreSqlArtifactStore(client);
      const journal = new PostgreSqlWorldCommandJournal(client);
      const ruleHost = {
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
              expected:
                command.type === "movement.start"
                  ? { partitionRevision: hydrated.document.state.revision }
                  : command.expected,
            },
          ),
          { journal, behavior: provisioned.behavior },
        );
        expect(
          result.outcome,
          result.outcome === "rejected" ? JSON.stringify(result.value) : undefined,
        ).toBe("committed");
        const committed = { scope, partitionSequence: result.events.at(-1)!.partitionSequence };
        while ((await recordRules(client, artifacts, committed, ruleHost, false)).continue) {}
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
      for (const [actorId, coordinates] of [
        [keeper, [15001n, 8000n]],
        ["fixture.companion", [15000n, 8000n]],
      ] as const)
        await execute(live, {
          ...advanceCommand(world, `visit-${actorId}`, 0n, null),
          type: "movement.start",
          payload: {
            schemaVersion: 1,
            objectId: actorId,
            destination: {
              kind: "pose",
              pose: { coordinates, frameId: "frame-grove", frameVersion: 1 },
            },
            unitsPerSecond: 1000n,
          },
        });
      const beforeDeath = await outgoing(live);
      expect(beforeDeath.length).toBeGreaterThan(0);
      const companionBefore = await outgoing(live, "fixture.companion");
      expect(companionBefore.length).toBeGreaterThan(0);
      const cut = await cursor(live);
      const death = await execute(
        live,
        advanceCommand(world, "death", 13000000000n, null, budget),
        false,
      );
      const keeperDeath = death.events.find(
        (event) =>
          event.type === "lifecycle.died" &&
          (event.payload as { lifecycleActorId?: string }).lifecycleActorId === keeper,
      )!;
      const companionDeath = death.events.find(
        (event) =>
          event.type === "lifecycle.died" &&
          (event.payload as { lifecycleActorId?: string }).lifecycleActorId === "fixture.companion",
      )!;
      expect((keeperDeath.partitionSequence - BigInt(cut) - 1n) / 2000n).not.toBe(
        (companionDeath.partitionSequence - BigInt(cut) - 1n) / 2000n,
      );
      const deathId = keeperDeath.eventId;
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
      let journalReads = 0;
      const counted: PostgreSqlClient = {
        query: (query, values) => {
          if (query.includes("SELECT event_bytes FROM clockgrove.events")) journalReads++;
          return client.query(query, values);
        },
      };
      await new PostgreSqlBranchTimelines(counted, { artifacts, decodeResource }).cognitionBaseline(
        system,
        scope,
      );
      const firstReads = journalReads;
      expect(firstReads).toBeGreaterThan(0);
      await new PostgreSqlBranchTimelines(counted, { artifacts, decodeResource }).cognitionBaseline(
        system,
        scope,
      );
      expect(journalReads).toBe(firstReads);
      const through = death.events.at(-1)!.partitionSequence;
      const rebuild = () =>
        rebuildActorCognition(
          system,
          scope,
          policy,
          keeper,
          through,
          perceptionReplayPorts(client, artifacts, system),
          undefined,
          relationships,
        );
      const historical = await rebuild();
      await execute(branch, advanceCommand(world, "after-death", 13000000001n, null, budget));
      expect(await rebuild()).toEqual(historical);
      const frozen = await outgoing(branch);
      expect(frozen.map((edge) => [edge.relationshipId, edge.cause, edge.simulationTime])).toEqual(
        beforeDeath.map((edge) => [edge.relationshipId, "owner-death", 10800000000]),
      );
      expect(frozen.map(({ provenance }) => provenance.sources.map(({ id }) => id))).toEqual(
        frozen.map(() => [deathId]),
      );
      await execute(branch, advanceCommand(world, "later-death", 13500000000n, null, budget));
      expect(await outgoing(branch)).toEqual(frozen);
      expect(
        (await outgoing(branch, "fixture.companion")).map((edge) => [
          edge.relationshipId,
          edge.cause,
          edge.simulationTime,
        ]),
      ).toEqual(companionBefore.map((edge) => [edge.relationshipId, "owner-death", 12528000000]));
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
