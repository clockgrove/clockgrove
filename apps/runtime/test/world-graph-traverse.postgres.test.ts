import { describe, expect, it } from "vitest";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

// Issue 543: the world graph's bounded traversal through the runtime's HTTP surface, with every typed
// refusal, the caller's ceiling and the audit; and the backfill that projects a world older than the
// graph from its journal, once.

const ROWS = `SELECT md5(concat_ws('|',
  (SELECT string_agg(row_to_json(n)::text, ',' ORDER BY node_id) FROM clockgrove.graph_nodes AS n),
  (SELECT string_agg(row_to_json(e)::text, ',' ORDER BY edge_id) FROM clockgrove.graph_edges AS e),
  (SELECT string_agg(row_to_json(v)::text, ',' ORDER BY edge_id, role) FROM clockgrove.graph_evidence AS v)))`;

describe("world graph traversal and backfill", () => {
  it.skipIf(isNativeWorldOwnerChild())(
    "owns PostgreSQL resources",
    async () => {
      await runNativeWorldOwnerProcess("apps/runtime/test/world-graph-traverse.postgres.test.ts");
    },
    210_000,
  );

  it.skipIf(!isNativeWorldOwnerChild())(
    "walks the graph within its bounds under the caller's ceiling, and backfills an older world once",
    async () => {
      await withNativeWorldOwner(async (owner) => {
        const { sql, scope } = owner;
        const traverse = (extra: Record<string, unknown> = {}) =>
          owner.request("/v1/runtime/graph/traverse", {
            schemaVersion: 1,
            ...scope,
            startNodeId: scope.spaceId,
            edgeTypes: ["located-in"],
            maxDepth: 4,
            maxNodes: 256,
            ...extra,
          });
        const ceiling = (classes: string[]) =>
          sql(
            `UPDATE clockgrove.world_memberships SET privacy_ceiling = '${JSON.stringify({ version: 1, allowedCategories: classes })}' WHERE principal_id NOT LIKE 'system:%'`,
          );
        const refused = (status: number, error: string) => ({ status, body: { error } });

        expect(await traverse()).toEqual(refused(403, "authorization_refused"));
        await sql(
          "UPDATE clockgrove.world_memberships SET grants = array_append(grants, 'runtime:world-inspect')",
        );
        // The fixture world's birth places its four entities in the hall: a star one edge deep, each
        // edge's evidence path its birth event and the command that committed it.
        const [eventId, commandId, recordedAt] = (
          await sql(
            `SELECT concat_ws('|', event_id, command_id, to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) FROM clockgrove.events WHERE event_type = 'WorldGenesisCreated'`,
          )
        ).split("|");
        const placed = ["beacon.cistern", "beacon.lamp", "beacon.larder", "beacon.master"];
        const edge = (from: string, ordinal: number, accessClass = "public_scene") => ({
          edgeId: `${eventId}#${ordinal}`,
          type: "located-in",
          from,
          to: "beacon.hall",
          validFrom: "100000",
          validTo: null,
          recordedFrom: recordedAt,
          recordedTo: null,
          supersededBy: null,
          accessClass,
          evidence: [
            {
              role: "source",
              eventId,
              eventType: "WorldGenesisCreated",
              simulationTime: "100000",
              recordedAt,
              commandId,
            },
          ],
        });
        const star = {
          schemaVersion: 1,
          nodes: [
            { nodeId: "beacon.hall", kind: "space", depth: 0 },
            ...placed.map((nodeId) => ({
              nodeId,
              kind: nodeId === "beacon.master" ? "actor" : "object",
              depth: 1,
            })),
          ],
          edges: placed.map((from, ordinal) => edge(from, ordinal)),
        };
        expect(await traverse()).toEqual({ status: 200, body: star });
        // Edges point from an entity to its place: walking out of the hall finds none, and before
        // the birth nothing was placed.
        expect(await traverse({ direction: "out" })).toEqual({
          status: 200,
          body: { schemaVersion: 1, nodes: [star.nodes[0]], edges: [] },
        });
        expect((await traverse({ asOf: "99999" })).body).toEqual({
          schemaVersion: 1,
          nodes: [star.nodes[0]],
          edges: [],
        });
        expect(
          (await traverse({ startNodeId: "beacon.lamp", direction: "out", asOf: "100000" })).body,
        ).toEqual({
          schemaVersion: 1,
          nodes: [
            { nodeId: "beacon.lamp", kind: "object", depth: 0 },
            { nodeId: "beacon.hall", kind: "space", depth: 1 },
          ],
          edges: [edge("beacon.lamp", 1)],
        });

        // Every bound is a typed refusal, never a part of the walk.
        expect(await traverse({ maxDepth: 5 })).toEqual(refused(422, "graph_depth_exceeded"));
        expect(await traverse({ maxNodes: 257 })).toEqual(refused(422, "graph_node_cap_exceeded"));
        expect(await traverse({ maxNodes: 4 })).toEqual(refused(422, "graph_node_cap_exceeded"));
        expect(await traverse({ edgeTypes: ["trusts"] })).toEqual(
          refused(422, "graph_edge_type_unknown"),
        );
        expect(await traverse({ startNodeId: "beacon.nowhere" })).toEqual(
          refused(404, "graph_node_not_found"),
        );
        expect(await traverse({ maxDepth: 0 })).toEqual(refused(400, "invalid_inspection_request"));
        // A simulation time past PostgreSQL's bigint is malformed, not a failed read.
        expect(await traverse({ asOf: "9223372036854775808" })).toEqual(
          refused(400, "invalid_inspection_request"),
        );
        // The 2 s statement deadline: an administrator holds the edges locked for longer.
        const held = owner.withSqlClient(async (client) => {
          await client.query("BEGIN");
          await client.query("LOCK TABLE clockgrove.graph_edges IN ACCESS EXCLUSIVE MODE");
          await client.query("SELECT pg_sleep(4)");
          await client.query("COMMIT");
        });
        for (let attempt = 0; attempt < 100; attempt++)
          if (
            (await sql(
              "SELECT count(*) FROM pg_locks WHERE relation = 'clockgrove.graph_edges'::regclass AND mode = 'AccessExclusiveLock' AND granted",
            )) === "1"
          )
            break;
        expect(await traverse()).toEqual(refused(503, "graph_deadline_exceeded"));
        await held;

        // The caller's ceiling: an edge of a class it lacks is never walked, nor a node reached only
        // through it; without the start node's class the start is unknown.
        await sql(
          `SET session_replication_role = replica; UPDATE clockgrove.graph_edges SET access_class = 'conversation' WHERE edge_id = '${eventId}#1'; UPDATE clockgrove.graph_evidence SET access_class = 'conversation' WHERE edge_id = '${eventId}#1'`,
        );
        expect((await traverse()).body).toEqual({
          ...star,
          nodes: star.nodes.filter((node) => node.nodeId !== "beacon.lamp"),
          edges: star.edges.filter((walked) => walked.from !== "beacon.lamp"),
        });
        await ceiling(["public_scene", "conversation"]);
        expect((await traverse()).body).toEqual({
          ...star,
          edges: placed.map((from, ordinal) =>
            edge(from, ordinal, ordinal === 1 ? "conversation" : "public_scene"),
          ),
        });
        await ceiling(["conversation", "operator_evidence"]);
        expect(await traverse()).toEqual(refused(404, "graph_node_not_found"));
        await ceiling(["public_scene"]);
        expect(
          await sql(
            "SELECT string_agg(concat_ws('|', entry_id, decision, reason_code), ',' ORDER BY access_id) FROM clockgrove.inspector_accesses WHERE subject = 'world-graph'",
          ),
        ).toBe(
          [
            "beacon.hall|deny|runtime-grant-missing",
            ...Array(3).fill("beacon.hall|allow|served"),
            "beacon.lamp|allow|served",
            "beacon.hall|allow|failed",
            "beacon.nowhere|allow|not-found",
            "beacon.hall|allow|failed",
            ...Array(2).fill("beacon.hall|allow|served"),
            "beacon.hall|allow|not-found",
          ].join(","),
        );

        // Backfill: a world older than the graph has no projection and a pending backfill. One
        // recovery run rebuilds it from the journal, as it was, and marks it done; the next does
        // nothing. Its partition also holds a runtime no-op's `operator_evidence` event, which the
        // rebuild reads past without projecting.
        await ceiling(["public_scene", "operator_evidence"]);
        const head = await sql(
          `SELECT head_sequence FROM clockgrove.timeline_partitions WHERE space_id = '${scope.spaceId}'`,
        );
        expect(
          (
            await owner.request("/v1/runtime/no-op", {
              ...scope,
              commandId: "graph-noop",
              actionId: "graph-noop",
              eventId: "graph-noop",
              authorityDecisionId: "graph-noop",
              routingEpoch: "1",
              authorityEpoch: "1",
              expectedProjectionRevision: head,
              issuedAt: "2026-10-01T00:00:00.000Z",
            })
          ).status,
        ).toBe(200);
        expect(
          await sql("SELECT privacy_class FROM clockgrove.events WHERE event_id = 'graph-noop'"),
        ).toBe("operator_evidence");
        await sql(
          `SET session_replication_role = replica; UPDATE clockgrove.graph_edges SET access_class = 'public_scene'; UPDATE clockgrove.graph_evidence SET access_class = 'public_scene'`,
        );
        const projected = await sql(ROWS);
        await sql(
          `SET session_replication_role = replica; DELETE FROM clockgrove.graph_evidence; DELETE FROM clockgrove.graph_edges; DELETE FROM clockgrove.graph_nodes; INSERT INTO clockgrove.graph_backfills (tenant_id, world_id, timeline_id) VALUES ('${scope.tenantId}', '${scope.worldId}', '${scope.timelineId}')`,
        );
        expect(await sql("SELECT count(*) FROM clockgrove.graph_edges")).toBe("0");
        await owner.reconcileDispatches();
        expect(await sql(ROWS)).toBe(projected);
        expect(owner.logs().filter((line) => line.includes("world_graph_backfill_failed"))).toEqual(
          [],
        );
        const marker = () =>
          sql(
            "SELECT concat_ws('|', rebuild_cursor::text, attempted_at, completed_at) FROM clockgrove.graph_backfills",
          );
        const done = await marker();
        expect(done).toMatch(/^\{"[^"]+": "\d+"\}\|[^|]+\|[^|]+$/u);
        await owner.reconcileDispatches();
        expect(await marker()).toBe(done);
        expect(await sql(ROWS)).toBe(projected);
        expect(await traverse()).toEqual({ status: 200, body: star });
      });
    },
    150_000,
  );
});
