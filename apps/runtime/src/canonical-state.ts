import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  type PostgreSqlBranchTimelines,
  type PostgreSqlClient,
  readyRuntimeSql,
  withClientTransaction,
} from "@clockgrove/persistence";

import type { CanonicalRuntimeState, RuntimeScope } from "./types.js";
import { RuntimeRouteNotFoundError } from "./types.js";

export interface CanonicalRuntimeStateSource {
  loadReadyRuntimeState(
    context: TrustedExecutionContext,
    scope: RuntimeScope,
  ): Promise<CanonicalRuntimeState>;
}

/** PostgreSQL adapter for accepted Wave 0 world, partition, and stream truth. */
export class PostgreSqlCanonicalRuntimeStateSource implements CanonicalRuntimeStateSource {
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly branches?: Pick<PostgreSqlBranchTimelines, "readBase">,
  ) {}

  async loadReadyRuntimeState(
    context: TrustedExecutionContext,
    scope: RuntimeScope,
  ): Promise<CanonicalRuntimeState> {
    assertTrustedScope(context, scope);
    const result = await withClientTransaction(
      this.client,
      {
        begin: "BEGIN READ ONLY",
        authorization: {
          tenantId: scope.tenantId,
          principalId: context.principalId,
          privacyCeiling: context.privacyCeiling,
        },
      },
      async () => {
        return this.client.query(readyRuntimeSql("standalone"), [
          scope.tenantId,
          scope.worldId,
          scope.timelineId,
          scope.spaceId,
        ]);
      },
    );
    let row = result.rows[0];
    if (!row && this.branches) {
      const base = await this.branches.readBase(context, scope);
      if (base)
        row = {
          partition_id: base.partitionId,
          routing_epoch: base.routingEpoch.toString(),
          head_sequence: base.coveredHeadSequence.toString(),
          stream_id: base.streamId,
        };
    }
    return canonicalStateFromRow(context, scope, row);
  }
}

export function canonicalStateFromRow(
  context: TrustedExecutionContext,
  scope: RuntimeScope,
  row: unknown,
): CanonicalRuntimeState {
  assertTrustedScope(context, scope);
  if (!isCanonicalRow(row)) throw new RuntimeRouteNotFoundError();
  const routingEpoch = BigInt(row.routing_epoch);
  return {
    ...scope,
    runtimeCellId: row.partition_id as CanonicalRuntimeState["runtimeCellId"],
    routingEpoch,
    // By design the durable routing epoch is also the authority epoch:
    // one epoch fences routes and writers; owner generation fences stale incarnations.
    authorityEpoch: routingEpoch,
    projectionRevision: BigInt(row.head_sequence),
    partitionId: row.partition_id as CanonicalRuntimeState["partitionId"],
    primaryStreamId: row.stream_id as CanonicalRuntimeState["primaryStreamId"],
    fidelity: "hot",
    lifecycleStatus: "ready",
  };
}

function assertTrustedScope(context: TrustedExecutionContext, scope: RuntimeScope): void {
  if (
    context.tenantId !== scope.tenantId ||
    context.worldId !== scope.worldId ||
    context.timelineId !== scope.timelineId ||
    context.spaceId !== scope.spaceId
  ) {
    throw new Error("trusted execution context does not authorize the runtime scope");
  }
}

function isCanonicalRow(value: unknown): value is {
  readonly partition_id: string;
  readonly routing_epoch: string | number;
  readonly head_sequence: string | number;
  readonly stream_id: string;
} {
  if (typeof value !== "object" || value === null) return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.partition_id === "string" &&
    typeof row.stream_id === "string" &&
    (typeof row.routing_epoch === "string" || typeof row.routing_epoch === "number") &&
    (typeof row.head_sequence === "string" || typeof row.head_sequence === "number")
  );
}
