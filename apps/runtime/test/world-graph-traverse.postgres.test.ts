// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: Graph traversal stays within its bounds and the caller's privacy ceiling and audits
//   each access
import { describe, expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { needsOwnDatabaseServer } from "../../../scripts/database/lib.mjs";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  untilFact,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

needsOwnDatabaseServer("it reads graph_edges locks from pg_locks by relation");

// Issue 543: the world graph's bounded traversal through the runtime's HTTP surface, with every typed
// refusal, the caller's ceiling and the audit.

describe("world graph traversal", () => {
  it.skipIf(isNativeWorldOwnerChild())(
    "owns PostgreSQL resources",
    async () => {
      await runNativeWorldOwnerProcess("apps/runtime/test/world-graph-traverse.postgres.test.ts");
    },
    210_000,
  );

  it.skipIf(!isNativeWorldOwnerChild())(
    "walks the graph within its bounds under the caller's ceiling",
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
        // The fixture world's birth places its five entities in the hall: a star one edge deep, each
        // edge's evidence path its birth event and the command that committed it.
        const [eventId, commandId, recordedAt] = (
          await sql(
            `SELECT concat_ws('|', event_id, command_id, to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) FROM clockgrove.events WHERE event_type = 'WorldGenesisCreated'`,
          )
        ).split("|");
        const placed = [
          "beacon.cistern",
          "beacon.lamp",
          "beacon.larder",
          "beacon.master",
          "beacon.pilot",
        ];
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
        await untilFact(
          async () =>
            (await sql(
              "SELECT count(*) FROM pg_locks WHERE relation = 'clockgrove.graph_edges'::regclass AND mode = 'AccessExclusiveLock' AND granted",
            )) === "1",
          30_000,
        );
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
      });
    },
    150_000,
  );
});
