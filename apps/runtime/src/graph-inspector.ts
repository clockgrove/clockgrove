import {
  GraphNodeNotFoundError,
  GraphTraversalRefusedError,
  NO_PRIVACY_CEILING,
  type RuntimeAuthorizationDenial,
  type WorldGraphTraversalRequest,
} from "@clockgrove/application";
import {
  ContractDecodeError,
  decodeBrowserScope,
  GRAPH_EDGE_TYPES,
  GRAPH_TRAVERSAL_DIRECTIONS,
  GRAPH_TRAVERSAL_MAX_DEPTH,
  GRAPH_TRAVERSAL_MAX_NODES,
  type GraphEdgeType,
  type GraphTraversal,
  type GraphTraversalDirection,
  type PrincipalId,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  type InspectorAccess,
  type PostgreSqlClient,
  PostgreSqlInspectorAudit,
  traverseWorldGraph,
} from "@clockgrove/persistence";
import { assertIdLengths, INSPECT_GRANT } from "./inspector.js";
import type { RuntimeScope } from "./types.js";
import { assertWorldCommandContext, worldAuthorization } from "./world-commands.js";

/** The world graph's bounded traversal (issue 543, `docs/protocols/world-graph.md`). */
export const GRAPH_ROUTES = ["/v1/runtime/graph/traverse"] as const;

/** The largest simulation time PostgreSQL's `bigint` holds, 2^63 - 1. */
const SIMULATION_TIME_MAX = 9_223_372_036_854_775_807n;

export interface GraphTraversalInput extends WorldGraphTraversalRequest {
  readonly scope: RuntimeScope;
}

const KEYS = [
  "schemaVersion",
  "tenantId",
  "worldId",
  "timelineId",
  "spaceId",
  "startNodeId",
  "edgeTypes",
  "maxDepth",
  "maxNodes",
];
const OPTIONAL = ["direction", "asOf"];

function count(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw new ContractDecodeError(path, "positive integer required");
  return value;
}

/**
 * Strict `{ schemaVersion: 1, tenantId, worldId, timelineId, spaceId, startNodeId, edgeTypes,
 * maxDepth, maxNodes }` plus optional `direction` (`out`, `in`, `both` by default) and `asOf` (a
 * decimal simulation time). A well-formed request over a decided bound (depth 4, 256 nodes) or naming
 * an edge type outside the closed list is a typed refusal, thrown before anything is read or audited.
 */
export function decodeGraphTraversalInput(value: unknown): GraphTraversalInput {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new ContractDecodeError("request", "object required");
  const input = value as Record<string, unknown>;
  if (
    input.schemaVersion !== 1 ||
    !KEYS.every((key) => key in input) ||
    !Object.keys(input).every((key) => KEYS.includes(key) || OPTIONAL.includes(key))
  )
    throw new ContractDecodeError("request", "invalid envelope");
  const scope = decodeBrowserScope({
    tenantId: input.tenantId,
    worldId: input.worldId,
    timelineId: input.timelineId,
    spaceId: input.spaceId,
  });
  const { startNodeId, edgeTypes, direction = "both", asOf } = input;
  if (typeof startNodeId !== "string")
    throw new ContractDecodeError("request.startNodeId", "node ID required");
  assertIdLengths([...Object.values(scope), startNodeId]);
  if (
    !Array.isArray(edgeTypes) ||
    edgeTypes.length === 0 ||
    !edgeTypes.every((type) => typeof type === "string")
  )
    throw new ContractDecodeError("request.edgeTypes", "edge types required");
  if (!GRAPH_TRAVERSAL_DIRECTIONS.includes(direction as GraphTraversalDirection))
    throw new ContractDecodeError("request.direction", "out, in or both");
  if (
    asOf !== undefined &&
    (typeof asOf !== "string" ||
      !/^(0|[1-9][0-9]{0,18})$/u.test(asOf) ||
      BigInt(asOf) > SIMULATION_TIME_MAX)
  )
    throw new ContractDecodeError("request.asOf", "decimal simulation time required");
  const maxDepth = count(input.maxDepth, "request.maxDepth");
  const maxNodes = count(input.maxNodes, "request.maxNodes");
  if (maxDepth > GRAPH_TRAVERSAL_MAX_DEPTH)
    throw new GraphTraversalRefusedError("graph_depth_exceeded");
  if (maxNodes > GRAPH_TRAVERSAL_MAX_NODES)
    throw new GraphTraversalRefusedError("graph_node_cap_exceeded");
  if (!edgeTypes.every((type) => (GRAPH_EDGE_TYPES as readonly string[]).includes(type)))
    throw new GraphTraversalRefusedError("graph_edge_type_unknown");
  return {
    scope,
    startNodeId,
    edgeTypes: [...new Set(edgeTypes as GraphEdgeType[])],
    direction: direction as GraphTraversalDirection,
    maxDepth,
    maxNodes,
    ...(asOf === undefined ? {} : { asOf: BigInt(asOf as string) }),
  };
}

/**
 * The world graph traversal under `runtime:world-inspect` in the request's exact scope, with the
 * inspector's rate limit and one `inspector_accesses` row (subject `world-graph`, the start node its
 * entry). It reads under the caller's own ceiling, so an edge or node of a class the ceiling lacks is
 * never returned; graph rows carry their own access class, so no `operator_evidence` is asked for.
 * It writes nothing but the audit row.
 */
export class PostgreSqlGraphInspector {
  private readonly audit: PostgreSqlInspectorAudit;
  constructor(private readonly client: PostgreSqlClient) {
    this.audit = new PostgreSqlInspectorAudit(client);
  }

  async inspect(
    input: GraphTraversalInput,
    context: TrustedExecutionContext,
  ): Promise<GraphTraversal> {
    try {
      assertWorldCommandContext(context, input.scope, INSPECT_GRANT);
    } catch (error) {
      await this.deny(input, context.principalId, undefined, context.correlationId);
      throw error;
    }
    const authorization = worldAuthorization(context);
    await this.audit.admit(authorization);
    let reasonCode: InspectorAccess["reasonCode"] = "failed";
    try {
      const { scope, ...request } = input;
      const walk = await traverseWorldGraph(this.client, authorization, scope, request);
      reasonCode = "served";
      return walk;
    } catch (error) {
      if (error instanceof GraphNodeNotFoundError) reasonCode = "not-found";
      throw error;
    } finally {
      await this.audit.record(authorization, access(input, "allow", reasonCode));
    }
  }

  /** Records a refused access under the requested tenant, whether or not the principal is a member. */
  deny(
    input: GraphTraversalInput,
    principalId: PrincipalId,
    denial: RuntimeAuthorizationDenial | undefined,
    correlationId?: import("@clockgrove/contracts").CorrelationId,
  ): Promise<void> {
    return this.audit.record(
      {
        tenantId: input.scope.tenantId,
        principalId,
        ...(correlationId === undefined ? {} : { correlationId }),
        privacyCeiling: NO_PRIVACY_CEILING,
      },
      access(input, "deny", denial?.reasonCode ?? "authority-mismatch"),
    );
  }
}

function access(
  input: GraphTraversalInput,
  decision: InspectorAccess["decision"],
  reasonCode: InspectorAccess["reasonCode"],
): InspectorAccess {
  const { worldId, timelineId, spaceId } = input.scope;
  return {
    subject: "world-graph",
    entryId: input.startNodeId,
    worldId,
    timelineId,
    spaceId,
    decision,
    reasonCode,
  };
}
