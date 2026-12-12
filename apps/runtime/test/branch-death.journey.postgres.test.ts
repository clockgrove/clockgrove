import * as A from "@clockgrove/application";
import { recordWorldPerceptions as record } from "@clockgrove/application";
import { decodeOpaqueId, type RelationshipRevisedPayload } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import * as P from "@clockgrove/persistence";
import {
  PostgreSqlBranchTimelines as Branches,
  PostgreSqlWorldOwnerReader as Owners,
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

it("freezes inherited owners across recovery pages and pins decimal-boundary authority at its first cutoff", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const baseWorld = await testWorld("fixture/reference");
    // Delay the second death across the existing 2,000-event recovery boundary; retain positive
    // outgoing ties so a decay beyond that death cannot hide behind an already-zero magnitude.
    const base = { ...baseWorld.source, dependencyArtifacts: [] as const };
    const source = rewriteFixture(base, {
      base: "fixture/reference",
      rewrites: {
        "actors/companion.json": (resource) => {
          const actor = resource as { lifecycle: object };
          return { ...actor, lifecycle: { ...actor.lifecycle, bornAt: 864000000n } };
        },
        "policies/relationship.json": (resource) => {
          const policy = resource as { types: Record<string, { decay: number }> };
          for (const type of Object.values(policy.types)) type.decay = 1;
          return policy;
        },
      },
    });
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
    const policy = A.perceptionPolicyOf(resources)!;
    const relationships = A.relationshipPolicyOf(resources)!;
    const cognition = { relationships };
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
      const artifacts = new P.PostgreSqlArtifactStore(client);
      const journal = new P.PostgreSqlWorldCommandJournal(client);
      const ports = perceptionReplayPorts(client, artifacts, system);
      const ruleHost = {
        submit: () => Promise.reject(new Error("disabled rules cannot submit")),
      };
      const execute = async (
        timelineId: typeof live,
        command: ReturnType<typeof advanceCommand>,
        perceive = true,
      ) => {
        const scope = { ...target, timelineId, partitionId: route.partitionId };
        const ownerScope = { ...scope, spaceId: route.spaceId };
        const hydrated = await new Owners(client).hydrate(provisioned.authorization, ownerScope);
        const request = { ...command, target: { ...command.target, timelineId } };
        if (command.type === "movement.start")
          request.expected = { partitionRevision: hydrated.document.state.revision };
        const partition = { ...provisioned.partition, target: scope, route: hydrated };
        const result = await A.executeWorldCommand(
          commandRequest({ ...provisioned, partition }, request),
          { journal, behavior: provisioned.behavior },
        );
        expect(
          result.outcome,
          result.outcome === "rejected" ? JSON.stringify(result.value) : undefined,
        ).toBe("committed");
        const committed = { scope, partitionSequence: result.events.at(-1)!.partitionSequence };
        while ((await recordRules(client, artifacts, committed, ruleHost, false)).continue) {}
        if (perceive)
          while ((await record(system, scope, policy, undefined, ports, cognition)).trailing) {}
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
        advanceCommand(world, "death", 11800000000n, null, budget),
        false,
      );
      const deathOf = (actorId: string) =>
        death.events.find(
          ({ type, payload }) =>
            type === "lifecycle.died" &&
            (payload as { lifecycleActorId?: string }).lifecycleActorId === actorId,
        )!;
      const keeperDeath = deathOf(keeper);
      const companionDeath = deathOf("fixture.companion");
      expect((keeperDeath.partitionSequence - BigInt(cut) - 1n) / 2000n).not.toBe(
        (companionDeath.partitionSequence - BigInt(cut) - 1n) / 2000n,
      );
      const forkAtDeath = (forkRequestId: string) =>
        new P.PostgreSqlTimelineForks(client, { artifacts }).fork(
          context,
          A.decodeForkRequest({
            version: 1,
            forkRequestId,
            tenantId: target.tenantId,
            worldId: target.worldId,
            parentTimelineId: live,
          }),
        );
      const fork = await forkAtDeath("lagging-death");
      expect(fork.manifest.perceptionCursors[0]!.coveredSequence).toBe(cut);
      const branch = fork.branchTimelineId;
      const scope = { ...target, timelineId: branch, partitionId: route.partitionId };
      const copyMembership = (timeline: string) =>
        sql(
          `INSERT INTO clockgrove.world_memberships SELECT (jsonb_populate_record(m,jsonb_build_object('timeline_id','${timeline}'))).* FROM clockgrove.world_memberships m WHERE timeline_id='${live}'`,
        );
      await copyMembership(branch);
      await new Branches(client, { artifacts, decodeResource }).materialize(
        constructTrustedExecutionContext({ ...context, timelineId: branch }),
        scope,
      );
      const counters = { journalReads: 0, time: 11800000000n };
      const counted: P.PostgreSqlClient = {
        query: (query, values) => {
          if (query.includes("SELECT event_bytes FROM clockgrove.events")) counters.journalReads++;
          return client.query(query, values);
        },
      };
      const baseline = (at = scope) =>
        new Branches(counted, { artifacts, decodeResource }).cognitionBaseline(system, at);
      await baseline();
      const firstReads = counters.journalReads;
      expect(firstReads).toBeGreaterThan(0);
      await baseline();
      expect(counters.journalReads).toBe(firstReads);
      const rebuild = (to = death.events.at(-1)!.partitionSequence) =>
        A.rebuildActorCognition(system, scope, policy, keeper, to, ports, undefined, relationships);
      const historical = await rebuild();
      await execute(branch, advanceCommand(world, "after-death", 11800000001n, null, budget));
      expect(await rebuild()).toEqual(historical);
      const frozen = await outgoing(branch);
      expect(frozen.map((edge) => [edge.relationshipId, edge.cause, edge.simulationTime])).toEqual(
        beforeDeath.map((edge) => [edge.relationshipId, "owner-death", 10800000000]),
      );
      expect(frozen.map(({ provenance }) => provenance.sources.map(({ id }) => id))).toEqual(
        frozen.map(() => [keeperDeath.eventId]),
      );
      await execute(branch, advanceCommand(world, "later-death", 11800000002n, null, budget));
      expect(await outgoing(branch)).toEqual(frozen);
      const companionFrozen = await outgoing(branch, "fixture.companion");
      expect(
        companionFrozen.map((edge) => [edge.relationshipId, edge.cause, edge.simulationTime]),
      ).toEqual(companionBefore.map((edge) => [edge.relationshipId, "owner-death", 11664000000]));
      const rebuilt = await rebuild(BigInt(await cursor(branch)));
      const terminal = rebuilt.drafts.filter(({ payload }) => payload.cause === "owner-death");
      expect(terminal.map(({ payload }) => payload)).toEqual(frozen);
      const boundary = (await forkAtDeath("decimal-boundary")).branchTimelineId;
      const boundaryScope = { ...scope, timelineId: boundary };
      await copyMembership(boundary);
      await new Branches(client, { artifacts, decodeResource }).materialize(
        constructTrustedExecutionContext({ ...context, timelineId: boundary }),
        boundaryScope,
      );
      // Fixture head jump puts real commits at 9999/10000 (review); no replay traverses the gap.
      await sql(
        `UPDATE clockgrove.timeline_partitions SET head_sequence=9998 WHERE timeline_id='${boundary}' AND partition_id='${scope.partitionId}'`,
      );
      for (const id of ["boundary-first", "boundary-second"])
        await execute(boundary, advanceCommand(world, id, ++counters.time, null, budget), false);
      expect(
        await sql(
          `SELECT string_agg(command_id || ':' || partition_sequence, ',' ORDER BY events.partition_sequence) FROM clockgrove.events WHERE timeline_id='${boundary}'`,
        ),
      ).toBe("boundary-first:9999,boundary-second:10000");
      const authority = (await baseline(boundaryScope))!;
      expect(authority.ownerDeaths!(9998n).size).toBe(0);
      expect(authority.ownerDeaths!(9999n).get(keeper)?.commandId).toBe("boundary-first");
    });
  });
});
