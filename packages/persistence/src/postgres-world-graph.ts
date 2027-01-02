import {
  GraphNodeNotFoundError,
  GraphTraversalRefusedError,
  type RuntimeAuthorizationContext,
  type WorldGraphBatch,
  type WorldGraphScope,
  type WorldGraphStore,
  type WorldGraphTraversalRequest,
} from "@clockgrove/application";
import {
  ContractDecodeError,
  decodeOpaqueId,
  GRAPH_TRAVERSAL_DEADLINE_MS,
  GRAPH_TRAVERSAL_DIRECTIONS,
  GRAPH_TRAVERSAL_MAX_DEPTH,
  GRAPH_TRAVERSAL_MAX_NODES,
  type GraphTraversal,
  type GraphTraversalRefusal,
} from "@clockgrove/contracts";

import { queryInParts } from "./postgres-statement-parts.js";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

// The world graph's writer (issue 543, migration 0097). Every row is written by the world's system
// principal, `system:world:<world>` (0017), through `clockgrove.project_world_graph`, whose policies
// admit no other principal. Rows are public world facts, so the writer's ceiling is `public_scene`.

const WRITER_CEILING = JSON.stringify({ version: 1, allowedCategories: ["public_scene"] });

const systemPrincipal = (worldId: string) => `system:world:${worldId}`;

async function project(
  client: PostgreSqlClient,
  scope: WorldGraphScope,
  batch: WorldGraphBatch,
): Promise<number> {
  const result = await queryInParts(
    client,
    "SELECT clockgrove.project_world_graph($1, $2, $3, $4::jsonb) AS changed",
    [scope.tenantId, scope.worldId, scope.timelineId, JSON.stringify(batch)],
  );
  return Number((result.rows[0] as { changed: number | string }).changed);
}

/**
 * Writes a batch inside the caller's open transaction, the one that commits the causing event: it
 * switches the transaction-local principal and ceiling to the world's system principal for the one
 * statement and restores `restore` after it. Three statements, and one for each part of a batch too
 * long for one (`queryInParts`); a failure aborts the transaction,
 * which also discards the switch.
 */
export async function writeWorldGraphInTransaction(
  client: PostgreSqlClient,
  scope: WorldGraphScope,
  batch: WorldGraphBatch,
  restore: RuntimeAuthorizationContext,
): Promise<number> {
  await client.query(
    "SELECT set_config('app.principal_id', $1, true), set_config('app.privacy_ceiling', $2, true)",
    [systemPrincipal(scope.worldId), WRITER_CEILING],
  );
  const changed = await project(client, scope, batch);
  await client.query(
    "SELECT set_config('app.principal_id', $1, true), set_config('app.privacy_ceiling', $2, true)",
    [restore.principalId, JSON.stringify(restore.privacyCeiling)],
  );
  return changed;
}

/** Writes the birth graph of a kept world if nobody has asked for its graph yet. */
export async function ensureWorldGraph(
  client: PostgreSqlClient,
  scope: Pick<WorldGraphScope, "tenantId" | "worldId">,
): Promise<void> {
  await client.query("SELECT clockgrove.ensure_world_graph($1, $2)", [
    scope.tenantId,
    scope.worldId,
  ]);
}

/**
 * Whether anything of a world has ever had this name, in whichever of its places. The graph names
 * everything made and is written with the event that made it, so the name is held until the caller's
 * transaction ends: of two places that make the same thing at once, the second sees the first's.
 */
export async function worldNameTaken(
  client: PostgreSqlClient,
  scope: WorldGraphScope,
  name: string,
): Promise<boolean> {
  const { tenantId, worldId, timelineId } = scope;
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 1969))", [
    JSON.stringify([tenantId, worldId, timelineId, name]),
  ]);
  await ensureWorldGraph(client, scope);
  const found = await client.query(
    `SELECT 1 FROM clockgrove.graph_nodes
      WHERE (tenant_id, world_id, timeline_id, node_id) = ($1, $2, $3, $4)`,
    [tenantId, worldId, timelineId, name],
  );
  return found.rows.length > 0;
}

/**
 * Runs a read of the world graph. When it finds nothing (`missing`), perhaps because nobody has asked
 * for this world's graph yet, makes sure of the birth graph and reads once more: another reader may
 * have written it since the first look. A read that finds its node pays nothing.
 */
export async function askingForGraph<T>(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: Pick<WorldGraphScope, "tenantId" | "worldId">,
  missing: abstract new (...values: never[]) => Error,
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof missing)) throw error;
    await withClientTransaction(client, { authorization }, () => ensureWorldGraph(client, scope));
    return read();
  }
}

/** The rebuild's store: each batch in its own transaction, as the world's system principal. */
export class PostgreSqlWorldGraphStore implements WorldGraphStore {
  constructor(private readonly client: PostgreSqlClient) {}

  project(scope: WorldGraphScope, batch: WorldGraphBatch): Promise<number> {
    return withClientTransaction(
      this.client,
      {
        authorization: {
          tenantId: decodeOpaqueId(scope.tenantId, "TenantId"),
          principalId: decodeOpaqueId(systemPrincipal(scope.worldId), "PrincipalId"),
          privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
        },
      },
      () => project(this.client, scope, batch),
    );
  }
}

/**
 * The bounded traversal (0100): one statement under the caller's own authorization, so row-level
 * security drops every row of another tenant or of a class the ceiling lacks, with the decided 2 s
 * statement deadline. A walk over its node cap (`CG028`), a request the SQL bound check refuses
 * (`CG029`) or a walk past the deadline (`57014`) is a typed refusal; nothing of it is returned.
 */
export function traverseWorldGraph(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: WorldGraphScope,
  request: WorldGraphTraversalRequest,
): Promise<GraphTraversal> {
  return askingForGraph(client, authorization, scope, GraphNodeNotFoundError, () =>
    traverseOnce(client, authorization, scope, request),
  );
}

async function traverseOnce(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: WorldGraphScope,
  request: WorldGraphTraversalRequest,
): Promise<GraphTraversal> {
  try {
    const walk = await withClientTransaction(
      client,
      { settings: { statement_timeout: String(GRAPH_TRAVERSAL_DEADLINE_MS) }, authorization },
      async () => {
        const result = await client.query(
          `SELECT clockgrove.traverse_world_graph($1, $2, $3, $4, $5::text[], $6, $7, $8, $9::bigint)
           AS walk`,
          [
            scope.tenantId,
            scope.worldId,
            scope.timelineId,
            request.startNodeId,
            request.edgeTypes,
            request.direction,
            request.maxDepth,
            request.maxNodes,
            request.asOf?.toString() ?? null,
          ],
        );
        return (result.rows[0] as { walk: Omit<GraphTraversal, "schemaVersion"> | null }).walk;
      },
    );
    if (walk === null) throw new GraphNodeNotFoundError(request.startNodeId);
    return { schemaVersion: 1, nodes: walk.nodes, edges: walk.edges };
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === "CG028") throw new GraphTraversalRefusedError("graph_node_cap_exceeded");
    if (code === "CG029") throw new GraphTraversalRefusedError(boundRefusal(request));
    if (code === "57014") throw new GraphTraversalRefusedError("graph_deadline_exceeded");
    throw error;
  }
}

/**
 * Which bound a request the SQL check refused (`CG029`) is over. The runtime's decoder refuses these
 * first; this keeps the answer typed if the SQL's copy of the edge-type list ever lags the contract.
 * The check also refuses a direction outside `out`, `in` and `both` and an empty edge-type list:
 * those are malformed requests, not bounds, so they throw the decoder's own `ContractDecodeError`,
 * which the route answers as it answers them (400 `invalid_inspection_request`).
 */
function boundRefusal(request: WorldGraphTraversalRequest): GraphTraversalRefusal {
  if (!(GRAPH_TRAVERSAL_DIRECTIONS as readonly unknown[]).includes(request.direction))
    throw new ContractDecodeError("request.direction", "out, in or both");
  if (!Array.isArray(request.edgeTypes) || request.edgeTypes.length === 0)
    throw new ContractDecodeError("request.edgeTypes", "edge types required");
  if (!Number.isInteger(request.maxDepth) || request.maxDepth < 1) return "graph_depth_exceeded";
  if (request.maxDepth > GRAPH_TRAVERSAL_MAX_DEPTH) return "graph_depth_exceeded";
  if (!Number.isInteger(request.maxNodes) || request.maxNodes < 1) return "graph_node_cap_exceeded";
  if (request.maxNodes > GRAPH_TRAVERSAL_MAX_NODES) return "graph_node_cap_exceeded";
  return "graph_edge_type_unknown";
}
