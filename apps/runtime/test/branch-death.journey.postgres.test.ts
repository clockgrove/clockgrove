// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 20
// test-claim: A fork after canonical death and before perception recovery freezes the dead owner's
//   outgoing ties with attributed death provenance; later branch advances preserve them and exact
//   cognition rebuild reproduces their terminal revisions.
import {
  decodeForkRequest,
  executeWorldCommand,
  perceptionPolicyOf,
  rebuildActorCognition,
  recordWorldPerceptions as record,
  relationshipPolicyOf,
} from "@clockgrove/application";
import { decodeOpaqueId, type RelationshipRevisedPayload } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  PostgreSqlBranchTimelines as Branches,
  PostgreSqlWorldOwnerReader as Owners,
  PostgreSqlArtifactStore,
  type PostgreSqlClient,
  PostgreSqlTimelineForks,
  PostgreSqlWorldCommandJournal,
} from "@clockgrove/persistence";
import { decodeResource, type ValidatedWorldPack } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { applyMigrations, withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { rewriteFixture } from "../local/showcase.js";
import { perceptionReplayPorts } from "../src/perceptions.js";
import { seedProvisioningBirth } from "../src/provisioning-birth.js";
import { recordCommittedRuleFirings as recordRules } from "../src/rule-firings.js";
import { trustedTestContext } from "./trusted-context.js";
import {
  advanceCommand as advance,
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
    const policy = perceptionPolicyOf(resources)!;
    const relationships = relationshipPolicyOf(resources)!;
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
      const artifacts = new PostgreSqlArtifactStore(client);
      const journal = new PostgreSqlWorldCommandJournal(client);
      let freezePages = 0;
      const traced: PostgreSqlClient = {
        query: (query, values) => {
          if (query.includes("edge AS (") && values?.[9] != null) freezePages++;
          return client.query(query, values);
        },
      };
      const ports = perceptionReplayPorts(traced, artifacts, system);
      const host = { submit: () => Promise.reject(new Error("disabled rules cannot submit")) };
      const execute = async (
        timelineId: typeof live,
        command: ReturnType<typeof advance>,
        perceive = true,
        rules = true,
      ) => {
        const scope = { ...target, timelineId, partitionId: route.partitionId };
        const ownerScope = { ...scope, spaceId: route.spaceId };
        const hydrated = await new Owners(client).hydrate(provisioned.authorization, ownerScope);
        const request = { ...command, target: { ...command.target, timelineId } };
        if (command.type === "movement.start")
          request.expected = { partitionRevision: hydrated.document.state.revision };
        const partition = { ...provisioned.partition, target: scope, route: hydrated };
        const result = await executeWorldCommand(
          commandRequest({ ...provisioned, partition }, request),
          { journal, behavior: provisioned.behavior },
        );
        expect(
          result.outcome,
          result.outcome === "rejected" ? JSON.stringify(result.value) : undefined,
        ).toBe("committed");
        const cut = { scope, partitionSequence: result.events.at(-1)!.partitionSequence };
        while (rules && (await recordRules(client, artifacts, cut, host, false)).continue) {}
        if (perceive)
          while ((await record(system, scope, policy, undefined, ports, cognition)).trailing) {}
        return result;
      };
      for (const [actorId, coordinates] of [
        [keeper, [15001n, 8000n]],
        ["fixture.companion", [15000n, 8000n]],
      ] as const)
        await execute(live, {
          ...advance(world, `visit-${actorId}`, 0n, null),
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
      // A valid retained perception stream crosses the cognitive journal's 2,000-row page.
      await sql(`CREATE TEMP TABLE perception_seed AS SELECT * FROM clockgrove.cognitive_events
        WHERE timeline_id='${live}' AND actor_id='${keeper}' AND event_type='PerceptionRecorded' LIMIT 1;
        INSERT INTO clockgrove.cognitive_events SELECT (jsonb_populate_record(seed,jsonb_build_object(
          'actor_sequence', n + (SELECT max(actor_sequence) FROM clockgrove.cognitive_events WHERE timeline_id='${live}' AND actor_id='${keeper}'),
          'event_id','retained-page-' || n))).* FROM perception_seed seed CROSS JOIN generate_series(1,2001) n;
        DROP TABLE perception_seed`);
      const cut = await cursor(live);
      const beforeDeathRevision = (
        await new Owners(client).hydrate(provisioned.authorization, {
          ...target,
          spaceId: route.spaceId,
        })
      ).document.state.revision;
      const death = await execute(live, advance(world, "death", 11800000000n, null, budget), false);
      const deathRevision = (eventId: string) =>
        Number(beforeDeathRevision) +
        death.events.findIndex((event) => event.eventId === eventId) +
        1;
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
      await new Branches(client, { artifacts, decodeResource }).materialize(
        constructTrustedExecutionContext({ ...context, timelineId: branch }),
        scope,
      );
      let journalReads = 0;
      const counted: PostgreSqlClient = {
        query: (query, values) => {
          if (
            query.includes("SELECT event_bytes FROM clockgrove.events") ||
            query.includes("SELECT death.event_id")
          )
            journalReads++;
          return client.query(query, values);
        },
      };
      const baseline = (at = scope) =>
        new Branches(counted, { artifacts, decodeResource }).cognitionBaseline(system, at);
      // Fault only the projected payload; canonical event bytes still identify the keeper's death.
      const keeperPayload = await sql(
        `SELECT payload FROM clockgrove.events WHERE event_id='${keeperDeath.eventId}'`,
      );
      await sql(`UPDATE clockgrove.events SET payload=(SELECT payload FROM clockgrove.events
        WHERE event_id='${companionDeath.eventId}') WHERE event_id='${keeperDeath.eventId}'`);
      await baseline();
      const firstReads = journalReads;
      expect(firstReads).toBeGreaterThan(0);
      await baseline();
      expect(journalReads).toBe(firstReads);
      const rebuild = (to = death.events.at(-1)!.partitionSequence) =>
        rebuildActorCognition(system, scope, policy, keeper, to, ports, undefined, relationships);
      const inherited = (await new Branches(client, {
        artifacts,
        decodeResource,
      }).cognitionBaseline(system, scope, keeper))!.drafts;
      expect(inherited.map(({ eventId }) => eventId)).toEqual(
        await json(`SELECT json_agg(event_id ORDER BY actor_sequence)
        FROM clockgrove.cognitive_events WHERE timeline_id='${live}' AND actor_id='${keeper}'
        AND event_type IN ('PerceptionRecorded','EpisodeRecorded','BeliefRevised','RelationshipRevised')`),
      );
      const historical = await rebuild();
      const first = await execute(
        branch,
        advance(world, "after-death", 11800000001n, null, budget),
        false,
      );
      // A prior empty inherited recovery page can leave precisely one page to the fork head.
      await sql(`INSERT INTO clockgrove.perception_cursors
        (tenant_id,world_id,timeline_id,partition_id,covered_sequence)
        VALUES ('${scope.tenantId}','${scope.worldId}','${branch}','${scope.partitionId}',
          ${death.events.at(-1)!.partitionSequence - 2000n})
        ON CONFLICT (tenant_id,timeline_id,partition_id) DO UPDATE
          SET covered_sequence=EXCLUDED.covered_sequence`);
      const repeated = {
        from: death.events.at(-1)!.partitionSequence,
        to: first.events.at(-1)!.partitionSequence,
        perceptions: [],
        end: { simulationTime: 11800000001, commandId: "after-death" },
      };
      const page = await record(system, scope, policy, repeated, ports, cognition);
      expect(page.recordedThrough).toBe(repeated.from);
      expect(page.trailing).toBe(true);
      while ((await record(system, scope, policy, repeated, ports, cognition)).trailing) {}
      expect(await rebuild()).toEqual(historical);
      const frozen = await outgoing(branch);
      const frozenPages = freezePages;
      expect(frozenPages).toBeGreaterThan(0);
      await execute(branch, advance(world, "later-death", 11800000002n, null, budget));
      expect(freezePages).toBe(frozenPages);
      expect(await outgoing(branch)).toEqual(frozen);
      const companionFrozen = await outgoing(branch, "fixture.companion");
      for (const [edges, before, event, time] of [
        [frozen, beforeDeath, keeperDeath, 10800000000],
        [companionFrozen, companionBefore, companionDeath, 11664000000],
      ] as const) {
        expect(edges.map((edge) => [edge.relationshipId, edge.cause, edge.simulationTime])).toEqual(
          before.map((edge) => [edge.relationshipId, "owner-death", time]),
        );
        expect(edges.map(({ provenance }) => provenance.sources)).toEqual(
          edges.map(() => [
            { kind: "event", id: event.eventId, revision: deathRevision(event.eventId) },
          ]),
        );
      }
      await sql(`UPDATE clockgrove.events SET payload='${keeperPayload.replaceAll("'", "''")}'::jsonb
        WHERE event_id='${keeperDeath.eventId}'`);
      const rebuilt = await rebuild(BigInt(await cursor(branch)));
      const terminal = rebuilt.drafts.filter(({ payload }) => payload.cause === "owner-death");
      expect(terminal.map(({ payload }) => payload)).toEqual(frozen);
      const firstSequence = first.events[0]!.partitionSequence;
      expect(firstSequence).toBeGreaterThanOrEqual(1000n);
      expect(firstSequence).toBeLessThan(10000n);
      // Fixture head jump crosses a decimal boundary; neither rules nor perception replay its gap.
      await sql(
        `UPDATE clockgrove.timeline_partitions SET head_sequence=9999 WHERE timeline_id='${branch}' AND partition_id='${scope.partitionId}'`,
      );
      const later = advance(world, "boundary-later", 11800000003n, null, budget);
      await execute(branch, later, false, false);
      expect(
        await sql(
          `SELECT min(partition_sequence) FROM clockgrove.events WHERE timeline_id='${branch}' AND command_id='boundary-later'`,
        ),
      ).toBe("10000");
      const authority = (await baseline())!;
      expect(authority.ownerDeaths!(firstSequence).get(keeper)?.commandId).toBe("after-death");
    });
  });
});
