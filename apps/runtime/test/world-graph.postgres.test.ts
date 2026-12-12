import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  GraphNodeNotFoundError,
  GraphTraversalRefusedError,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  rebuildWorldGraph,
  type WorldGraphRebuildCursor,
  type WorldGraphRebuildResult,
} from "@clockgrove/application";
import {
  ContractDecodeError,
  decodeGraphExtractionProposals,
  decodeOpaqueId,
  GRAPH_EDGE_TYPES,
} from "@clockgrove/contracts";
import {
  acceptGraphClaimInTransaction,
  decideGraphProposal,
  PostgreSqlJournal,
  PostgreSqlJournalRangeSource,
  PostgreSqlWorldGraphStore,
  PostgreSqlWorldProvisioningStore,
  traverseWorldGraph,
  withClientTransaction,
  writeGraphProposalsInTransaction,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { describe, expect, it } from "vitest";
import {
  withDisposableDatabase,
  // @ts-expect-error -- repository-local JavaScript helper has no declaration file.
} from "../../../scripts/database/lib.mjs";
import { admin, failedChecks, mismatchReview, ParityCluster } from "./journal-parity.js";
import { journalRequest, run } from "./journal-request.js";
import { connect, type DatabaseFixture } from "./world-fixture.js";

// Issue 543: the fixture's journals, replayed through the real world-command path, project the world
// graph in the transaction of each causing event; the rows match a committed golden, a rebuild from
// the journal writes the same bytes, a redelivery adds nothing, and a move closes the earlier edge.

const PACK = "fixture/reference";
const SCENARIOS = ["birth-and-parentage", "favorite-snack-house"] as const;
const GOLDEN = path.join(import.meta.dirname, "goldens", "world-graph.json");

/** The projection's columns the golden pins: everything but the wall-clock recorded times. */
const PINNED = `json_build_object(
  'nodes', (SELECT coalesce(json_agg(json_build_array(node_id, node_kind, first_event_id, access_class,
      principal_id) ORDER BY node_id), '[]') FROM clockgrove.graph_nodes),
  'edges', (SELECT coalesce(json_agg(json_build_array(edge_id, edge_type, from_node, to_node,
      source_event_id, valid_from::text, valid_to::text, ended_by_event_id, superseded_by, access_class,
      principal_id) ORDER BY valid_from, edge_id), '[]') FROM clockgrove.graph_edges),
  'evidence', (SELECT coalesce(json_agg(json_build_array(edge_id, role, event_id, access_class)
      ORDER BY edge_id, role), '[]') FROM clockgrove.graph_evidence))::text`;

/** Every column of every row, in key order: what a rebuild must reproduce byte for byte. */
const ALL_ROWS = `SELECT concat_ws(E'\\n',
  (SELECT string_agg(row_to_json(n)::text, E'\\n' ORDER BY tenant_id, world_id, timeline_id, node_id)
     FROM clockgrove.graph_nodes AS n),
  (SELECT string_agg(row_to_json(e)::text, E'\\n' ORDER BY tenant_id, edge_id) FROM clockgrove.graph_edges AS e),
  (SELECT string_agg(row_to_json(v)::text, E'\\n' ORDER BY tenant_id, edge_id, role)
     FROM clockgrove.graph_evidence AS v))`;

async function rebuild(
  fixture: DatabaseFixture,
  database: string,
  options: { readonly cursor?: WorldGraphRebuildCursor; readonly maxPages?: number } = {},
): Promise<WorldGraphRebuildResult> {
  const sql = (text: string) => admin(fixture, text, database);
  const [tenantId, worldId, timelineId] = (
    await sql("SELECT tenant_id || '|' || world_id || '|' || timeline_id FROM clockgrove.timelines")
  ).split("|") as [string, string, string];
  const partitions = (
    await sql("SELECT string_agg(partition_id, ',') FROM clockgrove.timeline_partitions")
  )
    .split(",")
    .map((partitionId) => ({ partitionId: decodeOpaqueId(partitionId, "PartitionId") }));
  const authorization = {
    tenantId: decodeOpaqueId(tenantId, "TenantId"),
    principalId: decodeOpaqueId(`system:world:${worldId}`, "PrincipalId"),
    privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
  } as const;
  const client = connect(fixture.environment, database);
  try {
    return await rebuildWorldGraph(
      authorization,
      {
        tenantId: authorization.tenantId,
        worldId: decodeOpaqueId(worldId, "WorldId"),
        timelineId: decodeOpaqueId(timelineId, "TimelineId"),
        partitions,
      },
      {
        events: new JournalRangeReader(
          new PostgreSqlJournalRangeSource(client, authorization),
          JOURNAL_EVENT_REGISTRY,
        ),
        birth: new PostgreSqlWorldProvisioningStore(client),
        decodeResource,
        store: new PostgreSqlWorldGraphStore(client),
      },
      options,
    );
  } finally {
    await client.close();
  }
}

describe("world facts project into an attributed, bounded graph", () => {
  it("persists source proposals, claims and immutable attributed operator decisions", async () => {
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      const cluster = await ParityCluster.create(fixture);
      const ran = await cluster.scenario(PACK, "favorite-snack-house");
      const database = ran.databases.get("main")!;
      const world = await cluster.world(PACK);
      const [tenantId, worldId, timelineId, spaceId, eventId] = (
        await admin(
          fixture,
          "SELECT tenant_id || '|' || world_id || '|' || timeline_id || '|' || space_id || '|' || event_id FROM clockgrove.events WHERE privacy_class='public_scene' ORDER BY journal_position LIMIT 1",
          database,
        )
      ).split("|") as [string, string, string, string, string];
      const scope = {
        tenantId: decodeOpaqueId(tenantId, "TenantId"),
        worldId: decodeOpaqueId(worldId, "WorldId"),
        timelineId: decodeOpaqueId(timelineId, "TimelineId"),
        spaceId,
        sourceId: "fixture-document",
        accessClass: "public_scene",
      };
      const proposals = await decodeGraphExtractionProposals(
        [
          {
            span: { byteStart: 0, byteEnd: 8 },
            confidence: 9500,
            content: { kind: "claim", statement: "The snack dish is in the attic." },
          },
          {
            span: { byteStart: 9, byteEnd: 15 },
            confidence: 100,
            content: { kind: "identity-link", mention: "the mayor", targetId: "fixture.keeper" },
          },
          {
            span: { byteStart: 16, byteEnd: 20 },
            confidence: 100,
            content: { kind: "identity-link", mention: "keeper", targetId: "fixture.keeper" },
          },
        ],
        {
          sourceHash: "a".repeat(64),
          extractor: "scripted",
          extractorVersion: "1",
          pageByteLengths: new Map([[undefined, 30]]),
        },
      );
      const system = {
        ...world.authorization,
        principalId: decodeOpaqueId(`system:world:${worldId}`, "PrincipalId"),
      };
      const factSql =
        "SELECT string_agg(row_to_json(e)::text, ',' ORDER BY edge_id) FROM clockgrove.graph_edges e WHERE edge_type IN ('located-in','parent-of','member-of')";
      const facts = await admin(fixture, factSql, database);
      const client = connect(fixture.environment, database);
      try {
        await withClientTransaction(client, { authorization: system }, async () => {
          await writeGraphProposalsInTransaction(client, scope, proposals);
          await writeGraphProposalsInTransaction(client, scope, proposals);
          const evidence = (
            await client.query(
              "SELECT event_id FROM clockgrove.graph_evidence v JOIN clockgrove.graph_edges e USING (tenant_id,edge_id) WHERE e.edge_type='located-in' LIMIT 1",
            )
          ).rows[0] as { event_id: string };
          // Two occurrences of identical bytes share a portable proposal but have independent graph rows.
          const claimProposal = proposals[0]!;
          const otherSource = { ...scope, sourceId: "copy-of-fixture-document" };
          await writeGraphProposalsInTransaction(client, otherSource, [claimProposal]);
          const accept = (source: typeof scope) =>
            acceptGraphClaimInTransaction(
              client,
              source,
              claimProposal.proposalId,
              eventId,
              evidence.event_id,
            );
          const original = await accept(scope);
          const copy = await accept(otherSource);
          expect(copy).not.toBe(original);
          expect(await accept(scope)).toBe(original);
          expect(await accept(otherSource)).toBe(copy);
        });
        await expect(
          decideGraphProposal(
            client,
            world.authorization,
            scope,
            proposals[1]!.proposalId,
            "accept",
          ),
        ).rejects.toMatchObject({ code: "42501" });
        await admin(
          fixture,
          `INSERT INTO clockgrove.world_memberships (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
          VALUES ('${tenantId}','${worldId}','${timelineId}','${spaceId}','${world.authorization.principalId}','graph-operator','graph-persona',ARRAY['member'],ARRAY['runtime:world-operate'],'{"version":1,"allowedCategories":["public_scene"]}',statement_timestamp())
          ON CONFLICT (tenant_id,world_id,timeline_id,space_id,principal_id) DO UPDATE SET grants=array_append(clockgrove.world_memberships.grants,'runtime:world-operate')`,
          database,
        );
        expect(
          await decideGraphProposal(
            client,
            world.authorization,
            scope,
            proposals[1]!.proposalId,
            "accept",
          ),
        ).toBe("accept");
        expect(
          await decideGraphProposal(
            client,
            world.authorization,
            scope,
            proposals[2]!.proposalId,
            "reject",
          ),
        ).toBe("reject");
        await expect(
          decideGraphProposal(
            client,
            world.authorization,
            scope,
            proposals[1]!.proposalId,
            "reject",
          ),
        ).rejects.toMatchObject({ code: "22023" });
        expect(
          await admin(fixture, "SELECT count(*) FROM clockgrove.graph_proposals", database),
        ).toBe("4");
        expect(await admin(fixture, factSql, database)).toBe(facts);
        expect(
          await admin(
            fixture,
            "SELECT DISTINCT byte_start || '|' || byte_end || '|' || extractor || '|' || extractor_version || '|' || confidence FROM clockgrove.graph_proposals WHERE content->>'kind'='claim'",
            database,
          ),
        ).toBe("0|8|scripted|1|9500");

        expect(
          await admin(
            fixture,
            `SELECT count(*) || '|' || count(DISTINCT c.claim_id) || '|' || count(DISTINCT c.proposal_id)
               FROM clockgrove.graph_claims c
               JOIN clockgrove.graph_edges a ON a.tenant_id=c.tenant_id AND a.edge_type='asserted'
                 AND a.from_node='source:' || c.source_id AND a.to_node=c.claim_id
               JOIN clockgrove.graph_edges d ON d.tenant_id=c.tenant_id AND d.edge_type='contradicts'
                 AND d.from_node=c.claim_id AND d.to_node='evidence:' || c.contradicted_event_id`,
            database,
          ),
        ).toBe("2|2|1");
        expect(
          await admin(
            fixture,
            "SELECT count(*) FROM clockgrove.graph_proposal_decisions WHERE principal_id=" +
              "'" +
              world.authorization.principalId +
              "'",
            database,
          ),
        ).toBe("2");
        const claimProposal = proposals[0]!.proposalId;
        const [evidence, otherEvent] = (
          await admin(
            fixture,
            `SELECT contradicted_event_id || '|' ||
          (SELECT event_id FROM clockgrove.events WHERE timeline_id='${timelineId}' AND space_id='${spaceId}'
            AND privacy_class='public_scene' AND event_id <> '${eventId}' ORDER BY journal_position LIMIT 1)
          FROM clockgrove.graph_claims WHERE source_id='${scope.sourceId}' AND proposal_id='${claimProposal}'`,
            database,
          )
        ).split("|");
        // A confidential source in another space can cite public facts from the same world.
        // Only the public fact endpoint retains public visibility.
        if (!evidence) throw new Error("fixture world fact missing");
        const privateSystem = {
          ...system,
          privacyCeiling: { version: 1, allowedCategories: ["public_scene", "operator_evidence"] },
        } as const;
        const privateRoute = {
          partitionId: "archive-partition",
          spaceId: "archive-space",
          streamId: "archive-stream",
        };
        await admin(
          fixture,
          `
          INSERT INTO clockgrove.timeline_partitions (tenant_id,world_id,timeline_id,partition_id,space_id)
            VALUES ('${tenantId}','${worldId}','${timelineId}','archive-partition','archive-space');
          INSERT INTO clockgrove.streams (tenant_id,world_id,timeline_id,partition_id,space_id,stream_id)
            VALUES ('${tenantId}','${worldId}','${timelineId}','archive-partition','archive-space','archive-stream');
        `,
          database,
        );
        const privateEvent = "event-private-document";
        const request = journalRequest(
          "a",
          "private-document",
          "operator_evidence",
          ["operator_evidence"],
          { eventId: privateEvent },
        );
        const target = { tenantId, worldId, timelineId };
        Object.assign(request.authorization, { tenantId, principalId: privateSystem.principalId });
        Object.assign(request.command.target, target, { id: worldId });
        Object.assign(request.authorityDecision, target);
        request.route = privateRoute;
        request.events = request.events.map((event) => ({ ...event, ...privateRoute }));
        request.dispatches = [];
        await run(new PostgreSqlJournal(client), request);
        const privateScope = {
          ...scope,
          spaceId: privateRoute.spaceId,
          sourceId: "private-fixture-document",
          accessClass: "operator_evidence",
        };
        const [privateProposal] = await decodeGraphExtractionProposals(
          [
            {
              span: { byteStart: 0, byteEnd: 12 },
              confidence: 8500,
              content: { kind: "claim", statement: "The private source puts the dish upstairs." },
            },
          ],
          {
            sourceHash: "b".repeat(64),
            extractor: "scripted",
            extractorVersion: "1",
            pageByteLengths: new Map([[undefined, 12]]),
          },
        );
        if (!privateProposal) throw new Error("fixture private claim missing");
        await withClientTransaction(client, { authorization: privateSystem }, () =>
          writeGraphProposalsInTransaction(client, privateScope, [privateProposal]),
        );
        const acceptPrivate = () =>
          acceptGraphClaimInTransaction(
            client,
            privateScope,
            privateProposal.proposalId,
            privateEvent,
            evidence,
          );
        const privateOnly = {
          ...privateSystem,
          privacyCeiling: {
            version: 1,
            allowedCategories: ["operator_evidence"],
          },
        } as const;
        await expect(
          withClientTransaction(client, { authorization: privateOnly }, acceptPrivate),
        ).rejects.toMatchObject({ code: "22023" });
        const privateClaim = await withClientTransaction(
          client,
          { authorization: privateSystem },
          acceptPrivate,
        );
        const projected = await withClientTransaction(
          client,
          { authorization: privateSystem },
          () =>
            client.query(
              `SELECT c.access_class AS claim, e.access_class AS edge, v.access_class AS link_evidence, n.access_class AS fact
           FROM clockgrove.graph_claims c
           JOIN clockgrove.graph_edges e ON (e.tenant_id,e.world_id,e.timeline_id,e.from_node)=(c.tenant_id,c.world_id,c.timeline_id,c.claim_id)
           JOIN clockgrove.graph_evidence v ON (v.tenant_id,v.world_id,v.timeline_id,v.edge_id)=(e.tenant_id,e.world_id,e.timeline_id,e.edge_id)
           JOIN clockgrove.graph_nodes n ON (n.tenant_id,n.world_id,n.timeline_id,n.node_id)=(e.tenant_id,e.world_id,e.timeline_id,e.to_node)
           WHERE c.claim_id=$1 AND e.edge_type='contradicts' AND n.first_event_id=$2`,
              [privateClaim, evidence],
            ),
        );
        expect(projected.rows).toEqual([
          {
            claim: "operator_evidence",
            edge: "operator_evidence",
            link_evidence: "operator_evidence",
            fact: "public_scene",
          },
        ]);
        const publicLinks = await withClientTransaction(client, { authorization: system }, () =>
          client.query(
            "SELECT edge_id FROM clockgrove.graph_edges WHERE from_node=$1 OR to_node=$1",
            [privateClaim],
          ),
        );
        expect(publicLinks.rows).toEqual([]);
        expect(await admin(fixture, factSql, database)).toBe(facts);
        const retry = (connection: typeof client, sourceEvent = eventId) =>
          withClientTransaction(connection, { authorization: system }, () =>
            acceptGraphClaimInTransaction(connection, scope, claimProposal, sourceEvent, evidence),
          );
        const other = connect(fixture.environment, database);
        try {
          const [first, again] = await Promise.all([retry(client), retry(other)]);
          expect(first).toBe(again);
          await expect(retry(client, otherEvent)).rejects.toMatchObject({ code: "22023" });
          await expect(
            decideGraphProposal(client, world.authorization, scope, claimProposal, "reject"),
          ).rejects.toMatchObject({ code: "22023" });
          const [contested] = await decodeGraphExtractionProposals(
            [
              {
                span: { byteStart: 21, byteEnd: 29 },
                confidence: 9000,
                content: { kind: "claim", statement: "The source describes a second dish." },
              },
            ],
            {
              sourceHash: "a".repeat(64),
              extractor: "scripted",
              extractorVersion: "1",
              pageByteLengths: new Map([[undefined, 30]]),
            },
          );
          if (!contested) throw new Error("fixture claim missing");
          await withClientTransaction(client, { authorization: system }, () =>
            writeGraphProposalsInTransaction(client, scope, [contested]),
          );
          const attempts = await Promise.allSettled([
            withClientTransaction(client, { authorization: system }, () =>
              acceptGraphClaimInTransaction(client, scope, contested.proposalId, eventId),
            ),
            decideGraphProposal(other, world.authorization, scope, contested.proposalId, "reject"),
          ]);
          expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
          expect(attempts.find((attempt) => attempt.status === "rejected")).toMatchObject({
            reason: { code: "22023" },
          });
          const decision = await admin(
            fixture,
            `SELECT
            EXISTS (SELECT 1 FROM clockgrove.graph_claims WHERE source_id='${scope.sourceId}' AND proposal_id='${contested.proposalId}')::text
            || '/' || EXISTS (SELECT 1 FROM clockgrove.graph_proposal_decisions WHERE source_id='${scope.sourceId}' AND proposal_id='${contested.proposalId}' AND decision='reject')::text`,
            database,
          );
          expect(decision).toBe(attempts[0].status === "fulfilled" ? "true/false" : "false/true");
        } finally {
          await other.close();
        }
      } finally {
        await client.close();
      }
    });
  });
  it("projects the fixture journals to the golden; a rebuild is byte-identical, a redelivery adds nothing, and a move closes the earlier edge", async () => {
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      const cluster = await ParityCluster.create(fixture);
      const pinned: Record<string, unknown> = {};
      const databases = new Map<string, string>();
      for (const scenario of SCENARIOS) {
        const ran = await cluster.scenario(PACK, scenario);
        expect(failedChecks(ran.runs), mismatchReview(ran.runs)).toEqual([]);
        const database = ran.databases.get("main")!;
        databases.set(scenario, database);
        pinned[scenario] = JSON.parse(await admin(fixture, `SELECT ${PINNED}`, database));

        // Rebuildable: drop the projection (as the administrator: the runtime can delete nothing)
        // and rebuild it from the journal; every byte of every row comes back.
        const live = await admin(fixture, ALL_ROWS, database);
        const drop = async () => {
          await cluster.tamper(
            database,
            `SET session_replication_role = replica;
             DELETE FROM clockgrove.graph_evidence; DELETE FROM clockgrove.graph_edges;
             DELETE FROM clockgrove.graph_nodes;`,
          );
          expect(await admin(fixture, ALL_ROWS, database)).toBe("");
        };
        await drop();
        expect((await rebuild(fixture, database)).changed).toBeGreaterThan(0);
        expect(await admin(fixture, ALL_ROWS, database)).toBe(live);
        // Every event delivered again: nothing is added or changed.
        expect((await rebuild(fixture, database)).changed).toBe(0);
        expect(await admin(fixture, ALL_ROWS, database)).toBe(live);

        // A checkpointed rebuild, one page per run, each run resuming from the cursor the last
        // returned, writes the same bytes.
        await drop();
        let cursor: WorldGraphRebuildCursor = {};
        for (let runs = 0; ; runs += 1) {
          expect(runs).toBeLessThan(20);
          const run = await rebuild(fixture, database, { cursor, maxPages: 1 });
          cursor = run.cursor;
          if (run.done) break;
        }
        expect(await admin(fixture, ALL_ROWS, database)).toBe(live);

        // A world older than the graph: its last move was projected before its history (a run
        // resumed at that move's sequence writes only it and what follows). The rebuild from the
        // start then reaches edges and nodes that are already there, and ends with the same bytes.
        const [partition, sequence] = (
          await admin(
            fixture,
            `SELECT event.partition_id || '|' || event.partition_sequence
               FROM clockgrove.graph_edges AS edge
               JOIN clockgrove.events AS event
                 ON event.tenant_id = edge.tenant_id AND event.event_id = edge.source_event_id
              WHERE edge.edge_type = 'located-in' AND event.event_type = 'location.changed'
              ORDER BY event.journal_position DESC LIMIT 1`,
            database,
          )
        ).split("|") as [string, string];
        await drop();
        await rebuild(fixture, database, { cursor: { [partition]: sequence } });
        const partial = await admin(fixture, ALL_ROWS, database);
        expect(partial).not.toBe("");
        expect(partial).not.toBe(live);
        await rebuild(fixture, database);
        expect(await admin(fixture, ALL_ROWS, database)).toBe(live);
        expect((await rebuild(fixture, database)).changed).toBe(0);
      }
      expect(pinned).toEqual(JSON.parse(await readFile(GOLDEN, "utf8")));

      const neutral: Record<string, unknown> = {};
      for (const scenario of SCENARIOS) {
        const ran = await cluster.scenario(
          "../packages/simulator/test/fixtures/neutral/fixture/reference",
          scenario,
        );
        expect(failedChecks(ran.runs), mismatchReview(ran.runs)).toEqual([]);
        neutral[scenario] = JSON.parse(
          await admin(fixture, `SELECT ${PINNED}`, ran.databases.get("main")!),
        );
      }
      expect(neutral).toEqual(
        JSON.parse(
          await readFile(
            path.join(import.meta.dirname, "goldens/world-graph-neutral.json"),
            "utf8",
          ),
        ),
      );

      // Temporal validity, read as the world's member through RLS: the dependent walks into the den
      // and back out to the neighborhood; each move closes the open edge and supersedes it.
      const database = databases.get("favorite-snack-house")!;
      const world = await cluster.world(PACK);
      const client = connect(fixture.environment, database);
      try {
        const asOf = (time: bigint) =>
          withClientTransaction(client, { authorization: world.authorization }, async () =>
            (
              await client.query(
                `SELECT to_node FROM clockgrove.graph_edges
                  WHERE from_node = 'fixture.dependent' AND edge_type = 'located-in'
                    AND valid_from <= $1 AND (valid_to IS NULL OR valid_to > $1)`,
                [time.toString()],
              )
            ).rows.map((row) => (row as { to_node: string }).to_node),
          );
        expect(await asOf(8_726_400_499n)).toEqual(["fixture.neighborhood"]);
        expect(await asOf(8_726_400_500n)).toEqual(["fixture.den"]);
        expect(await asOf(8_899_199_999n)).toEqual(["fixture.den"]);
        expect(await asOf(8_899_200_000n)).toEqual(["fixture.neighborhood"]);
        const chain = await withClientTransaction(
          client,
          { authorization: world.authorization },
          async () =>
            (
              await client.query(
                `SELECT edge.to_node, edge.valid_from::text, edge.valid_to::text,
                        next.to_node AS next_to, next.valid_from::text AS next_from
                   FROM clockgrove.graph_edges AS edge
                   LEFT JOIN clockgrove.graph_edges AS next
                     ON next.tenant_id = edge.tenant_id AND next.edge_id = edge.superseded_by
                  WHERE edge.from_node = 'fixture.dependent' AND edge.edge_type = 'located-in'
                  ORDER BY edge.valid_from`,
              )
            ).rows,
        );
        expect(chain).toEqual([
          {
            to_node: "fixture.neighborhood",
            valid_from: "8640000000",
            valid_to: "8726400500",
            next_to: "fixture.den",
            next_from: "8726400500",
          },
          {
            to_node: "fixture.den",
            valid_from: "8726400500",
            valid_to: "8899200000",
            next_to: "fixture.neighborhood",
            next_from: "8899200000",
          },
          {
            to_node: "fixture.neighborhood",
            valid_from: "8899200000",
            valid_to: null,
            next_to: null,
            next_from: null,
          },
        ]);

        // The traversal reads the same rule: as of the stay in the den, the dependent's walk out is
        // the closed den edge, superseded by the move back, its evidence the move in (source) then
        // the move out (ended).
        const [tenantId, worldId, timelineId] = (
          await admin(
            fixture,
            "SELECT tenant_id || '|' || world_id || '|' || timeline_id FROM clockgrove.timelines",
            database,
          )
        ).split("|") as [string, string, string];
        const utc = (column: string) =>
          `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
        const evidence = (column: string) =>
          `(SELECT json_build_object('eventId', event_id, 'eventType', event_type,
              'simulationTime', simulation_time::text, 'recordedAt', ${utc("recorded_at")},
              'commandId', command_id) FROM clockgrove.events WHERE event_id = edge.${column})`;
        const den = JSON.parse(
          await admin(
            fixture,
            `SELECT json_build_object('edgeId', edge_id, 'recordedFrom', ${utc("recorded_from")},
                'recordedTo', ${utc("recorded_to")}, 'supersededBy', superseded_by,
                'source', ${evidence("source_event_id")}, 'ended', ${evidence("ended_by_event_id")})
               FROM clockgrove.graph_edges AS edge
              WHERE from_node = 'fixture.dependent' AND valid_from = 8726400500`,
            database,
          ),
        ) as {
          edgeId: string;
          recordedFrom: string;
          recordedTo: string;
          supersededBy: string;
          source: Record<string, string>;
          ended: Record<string, string>;
        };
        expect(den.recordedTo).not.toBeNull();
        expect(den.supersededBy).not.toBeNull();
        expect(den.source.simulationTime).toBe("8726400500");
        expect(den.ended.simulationTime).toBe("8899200000");
        const scope = { tenantId, worldId, timelineId };
        const walk = (startNodeId: string, edgeTypes: readonly string[], asOf?: bigint) =>
          traverseWorldGraph(client, world.authorization, scope, {
            startNodeId,
            edgeTypes: edgeTypes as never,
            direction: "out",
            maxDepth: 1,
            maxNodes: 256,
            ...(asOf === undefined ? {} : { asOf }),
          });
        expect(await walk("fixture.dependent", ["located-in"], 8_899_199_999n)).toEqual({
          schemaVersion: 1,
          nodes: [
            { nodeId: "fixture.dependent", kind: "actor", depth: 0 },
            { nodeId: "fixture.den", kind: "object", depth: 1 },
          ],
          edges: [
            {
              edgeId: den.edgeId,
              type: "located-in",
              from: "fixture.dependent",
              to: "fixture.den",
              validFrom: "8726400500",
              validTo: "8899200000",
              recordedFrom: den.recordedFrom,
              recordedTo: den.recordedTo,
              supersededBy: den.supersededBy,
              accessClass: "public_scene",
              evidence: [
                { role: "source", ...den.source },
                { role: "ended", ...den.ended },
              ],
            },
          ],
        });
        // The SQL bound check's copy of the closed edge-type list admits every contract type.
        await expect(walk("fixture.nowhere", GRAPH_EDGE_TYPES)).rejects.toThrow(
          GraphNodeNotFoundError,
        );
        // A request the SQL bound check refuses (CG029) is a typed refusal, never an untyped error.
        await expect(walk("fixture.dependent", ["trusts"])).rejects.toEqual(
          new GraphTraversalRefusedError("graph_edge_type_unknown"),
        );
        // An empty edge-type list is a malformed request, answered as the route's decoder answers it.
        await expect(walk("fixture.dependent", [])).rejects.toEqual(
          new ContractDecodeError("request.edgeTypes", "edge types required"),
        );
        await expect(
          traverseWorldGraph(client, world.authorization, scope, {
            startNodeId: "fixture.dependent",
            edgeTypes: ["located-in"],
            direction: "sideways" as never,
            maxDepth: 1,
            maxNodes: 256,
          }),
        ).rejects.toEqual(new ContractDecodeError("request.direction", "out, in or both"));
      } finally {
        await client.close();
      }
    });
  }, 600_000);
});
