// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 7
// test-claim: Reading relationships for a chunk and writing the chunk's cognitive events read no more
//   stored rows after a long history than after a short one, on a branch left idle too. What was perceived of an act since
//   taken back is not recorded. A quiet decay pass reads no current edges at either population.
import { executeWorldCommand } from "@clockgrove/application";
import { type CognitiveEventDraft, decodeOpaqueId } from "@clockgrove/contracts";
import {
  canonicalBytes,
  formEpisode,
  relationshipIdOf,
  relationshipRevisionId,
  sha256Hex,
} from "@clockgrove/kernel";
import {
  type PostgreSqlClient,
  PostgreSqlPerceptionStore,
  PostgreSqlWorldCommandJournal,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { applyMigrations, withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import {
  advanceCommand,
  commandRequest,
  type DatabaseFixture,
  provisionTestWorld,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

const ACTORS = ["growth.ash", "growth.birch", "growth.cedar"];
const EDGES = ACTORS.flatMap((from) =>
  ACTORS.filter((to) => to !== from).map((to) => [from, to] as const),
);
const CHUNK_MS = 1000;
/** The stored record's rows this transaction has read, by any plan, its policies' reads included. */
const ROWS_READ = `SELECT sum(seq_tup_read + coalesce(idx_tup_fetch, 0))::int AS rows,
   (SELECT (seq_tup_read + coalesce(idx_tup_fetch, 0))::int FROM pg_stat_xact_user_tables
     WHERE schemaname='clockgrove' AND relname='actor_relationships') AS edges
  FROM pg_stat_xact_user_tables
 WHERE schemaname = 'clockgrove' AND relname IN ('cognitive_events', 'authority_decisions')`;

it("reads as few stored rows for a chunk of an old world as of a young one", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const world = await testWorld("fixture/reference");
    const provisioned = await provisionTestWorld(fixture, world, "principal-growth");
    const sql = truthOf(fixture);
    const { tenantId, worldId, timelineId } = provisioned.partition.target;
    const scope = { ...provisioned.partition.target, ...provisioned.partition.route };
    const authorization = {
      tenantId: decodeOpaqueId(tenantId, "TenantId"),
      principalId: decodeOpaqueId(`system:world:${worldId}`, "PrincipalId"),
      privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
    } as const;
    const commandId = "growth-advance";
    const start = BigInt(await sql("SELECT max(simulation_time) FROM clockgrove.events"));
    await withClient(fixture.environment, (client) =>
      executeWorldCommand(
        commandRequest(provisioned, advanceCommand(world, commandId, start + 1n, null)),
        { journal: new PostgreSqlWorldCommandJournal(client), behavior: provisioned.behavior },
      ),
    );

    const draft = (
      type: CognitiveEventDraft["type"],
      actorId: string,
      eventId: string,
      simulationTime: number,
      payload: Record<string, unknown>,
    ): CognitiveEventDraft => ({
      type,
      actorId,
      eventId: decodeOpaqueId(eventId, "EventId"),
      schemaVersion: type === "RelationshipRevised" ? 1 : 2,
      simulationTime: BigInt(simulationTime),
      privacyClass: "private_cognition",
      payload,
      payloadHash: `sha256:${sha256Hex(canonicalBytes(payload))}`,
    });
    const provenance = (ownerActorId: string, ...sources: { kind: string; id: string }[]) => ({
      ownerActorId,
      sources: sources.map((source) => ({ ...source, revision: 1 })),
      acquisition: "direct-perception",
      epistemic: "direct",
      policyVersion: "growth@1",
      modelVersion: "none",
    });
    /** Chunk `n`: everyone is told something, remembers it, and trusts everyone else anew. */
    const chunk = (n: number): CognitiveEventDraft[] => {
      const at = n * CHUNK_MS;
      const event = { kind: "event", id: `growth-event:${n}` };
      const told = ACTORS.flatMap((actorId) => {
        const perceptionId = `growth-perception:${actorId}:${n}`;
        const perception = draft("PerceptionRecorded", actorId, perceptionId, at, {
          perceptionId,
          provenance: provenance(actorId, event),
          sourceEventId: event.id,
          sourceEventType: "social.told",
          sourceRevision: 1,
          reasonCode: "direct-target",
          detailLevel: "full",
          modality: "sight",
          resolverVersion: "growth@1",
          perceived: {
            simulationTime: at,
            spaceId: scope.spaceId,
            regionIds: [],
            actorId: "growth.teller",
            targetId: actorId,
          },
        });
        return [perception, formEpisode(perception)!];
      });
      const trusted = EDGES.map(([fromActorId, toActorId]) => {
        const relationshipId = relationshipIdOf(worldId, fromActorId, toActorId, "trust");
        const perception = { kind: "perception", id: `growth-perception:${fromActorId}:${n}` };
        const revisionId = (revision: number) =>
          relationshipRevisionId(relationshipId, timelineId, revision);
        return draft("RelationshipRevised", fromActorId, revisionId(n), at, {
          relationshipId,
          provenance: provenance(fromActorId, event, perception),
          fromActorId,
          toActorId,
          type: "trust",
          magnitude: n,
          revision: n,
          previousRevisionId: n === 1 ? null : revisionId(n - 1),
          cause: "evidence",
          evidence: { kind: "presence", perceptionId: perception.id, sourceEventId: event.id },
          reinforcedAt: at,
          simulationTime: at,
        });
      });
      return [...told, ...trusted];
    };

    let chunks = 0;
    /** Runs one store call and answers it with the rows its transaction read. */
    const counted = <T>(call: (store: PostgreSqlPerceptionStore) => Promise<T>) =>
      withClient(fixture.environment, async (client) => {
        let rows: unknown;
        const counting: PostgreSqlClient = {
          query: async (text, values) => {
            if (text === "COMMIT") [rows] = (await client.query(ROWS_READ)).rows;
            return client.query(text, values);
          },
        };
        const answer = await call(new PostgreSqlPerceptionStore(counting));
        return { answer, ...(rows as { rows: number; edges: number }) };
      });
    const live = () => {
      const drafts = chunk(++chunks);
      return counted((store) =>
        store.record(
          authorization,
          scope,
          0n,
          0n,
          drafts.map((each) => ({ commandId, draft: each })),
        ),
      );
    };
    const next = async () => {
      const history = await counted((store) =>
        store.relationshipHistory(authorization, scope, {
          actorIds: ACTORS,
          touched: [],
          from: chunks * CHUNK_MS,
        }),
      );
      // Each edge's revision in force and the one before the chunk, and nothing older.
      expect(history.answer.map(({ payload }) => payload.revision)).toEqual(
        EDGES.flatMap(() => [chunks - 1, chunks]),
      );
      const written = await live();
      expect(written.answer).toBe("recorded");
      // A branch that has stood idle since the second chunk still reads its cut.
      const inherited = await counted((store) =>
        store.relationshipHistory(authorization, branch, {
          actorIds: ACTORS,
          touched: [],
          from: 2 * CHUNK_MS,
        }),
      );
      expect(inherited.answer.map(({ payload }) => payload.revision)).toEqual(
        EDGES.flatMap(() => [1, 2]),
      );
      return { read: history.rows, write: written.rows, inherited: inherited.rows };
    };
    /** Offers an experience under one ID and then under its own: the rows the second offer read. */
    const offeredTwice = async (n: number) => {
      const [seen, own] = chunk(n) as [CognitiveEventDraft, CognitiveEventDraft];
      const first = decodeOpaqueId(`growth-episode:${n}`, "EventId");
      const payload = { ...own.payload, episodeId: first };
      const other = draft("EpisodeRecorded", own.actorId, first, n * CHUNK_MS, payload);
      await counted((store) =>
        store.record(authorization, scope, 0n, 0n, [{ commandId, draft: seen }]),
      );
      const offer = (episode: CognitiveEventDraft) =>
        counted((store) =>
          store.proposeEpisode(authorization, scope, { commandId, draft: episode }),
        );
      expect((await offer(other)).answer).toEqual({ status: "recorded", episodeId: first });
      const again = await offer(own);
      expect(again.answer).toEqual({ status: "linked", episodeId: first });
      return again.rows;
    };

    await live();
    await live();
    const branch = { ...scope, timelineId: decodeOpaqueId("growth-branch", "TimelineId") };
    // Only the cut is read here, so the fork's other records are left out.
    await sql(`SET session_replication_role = replica;
      INSERT INTO clockgrove.fork_manifests (tenant_id, world_id, parent_timeline_id, branch_timeline_id,
        fork_request_id, command_id, schema_version, manifest, manifest_hash, barrier_pause_ms,
        barrier_snapshot, physical_members, principal_id, authority_decision_id)
      SELECT '${tenantId}', '${worldId}', '${timelineId}', '${branch.timelineId}', 'growth',
        'trusted:fork:growth', 1, jsonb_build_object('cognitiveHeads', jsonb_agg(head)), repeat('f', 64), 0,
        pg_current_snapshot(), '[]', '${authorization.principalId}', 'growth'
        FROM (SELECT actor_id AS "actorId", max(actor_sequence)::text AS "actorSequence"
                FROM clockgrove.cognitive_events WHERE actor_id LIKE 'growth.%' GROUP BY actor_id) AS head`);
    // The fixture inserted the manifest with triggers disabled.
    await sql("SELECT clockgrove.pin_relationship_decay(f) FROM clockgrove.fork_manifests f");
    // The planner's statistics stay a young world's: what it then chooses must hold for an old one.
    await sql("ANALYZE");
    const young = await next();
    const youngOffer = await offeredTwice(1001);
    await sql(`WITH copy AS (
        SELECT jsonb_build_object('command_id', 'growth-' || n, 'authority_decision_id', 'growth-' || n) AS ids
          FROM generate_series(1, 1000) AS n
      ), decided AS (
        INSERT INTO clockgrove.authority_decisions
        SELECT (jsonb_populate_record(decision, ids)).* FROM clockgrove.authority_decisions decision, copy
         WHERE command_id = '${commandId}'
      )
      INSERT INTO clockgrove.command_receipts
      SELECT (jsonb_populate_record(receipt, ids)).* FROM clockgrove.command_receipts receipt, copy
       WHERE command_id = '${commandId}'`);
    while (chunks < 100) await live();
    const old = await next();
    const oldOffer = await offeredTwice(1002);

    expect(young.read).toBe(EDGES.length);
    expect(old.read).toBe(EDGES.length);
    expect(old.inherited).toBe(young.inherited);
    expect(oldOffer).toBeLessThanOrEqual(youngOffer);
    expect(old.write).toBeLessThanOrEqual(young.write);

    // The parent's edges have all been refreshed since the cut. No current
    // resident is due, but every inherited edge still decays at the old time.
    const due = (where: typeof scope) =>
      counted((store) =>
        store.relationshipHistory(authorization, where, {
          actorIds: [],
          touched: [],
          decayBefore: 2 * CHUNK_MS,
          from: 3 * CHUNK_MS,
        }),
      );
    expect((await due(branch)).answer.map(({ payload }) => payload.revision)).toEqual(
      EDGES.map(() => 2),
    );
    for (const size of [128, 12800]) {
      await sql(`SET session_replication_role = replica;
        INSERT INTO clockgrove.actor_relationships
        SELECT (jsonb_populate_record(edge::clockgrove.actor_relationships, jsonb_build_object('actor_id','sleeping-'||n))).*
        FROM (SELECT * FROM clockgrove.actor_relationships WHERE actor_id='growth.ash' LIMIT 1) edge,
             generate_series(1,${size}) n ON CONFLICT DO NOTHING;
        ANALYZE clockgrove.actor_relationships`);
      const quiet = await due(scope);
      expect(quiet.answer).toEqual([]);
      expect(quiet.edges).toBe(0);
    }

    // A pass that read the act before a player took it back learns nothing from it.
    await sql(`INSERT INTO clockgrove.undo_lines (tenant_id, world_id, timeline_id, line)
        VALUES ('${tenantId}', '${worldId}', '${timelineId}', 1);
      INSERT INTO clockgrove.taken_back (tenant_id, world_id, timeline_id, partition_id, after_sequence, through_sequence)
        SELECT tenant_id, world_id, timeline_id, partition_id, min(partition_sequence) - 1, max(partition_sequence)
          FROM clockgrove.journal_events WHERE command_id = '${commandId}' GROUP BY 1, 2, 3, 4`);
    const known = "SELECT count(*) FROM clockgrove.cognitive_events";
    const before = await sql(known);
    expect((await live()).answer).toBe("moved");
    expect(await sql(known)).toBe(before);
  });
});
