import type {
  InspectedSchedule,
  RuntimeAuthorizationContext,
  RuntimeAuthorizationScope,
} from "@clockgrove/application";
import type { CommandId } from "@clockgrove/contracts";
import type { PostgreSqlBranchTimelines } from "./postgres-timeline-branches.js";
import {
  decodeScheduleLinkRow,
  type PostgreSqlClient,
  withClientTransaction,
} from "./postgres-transaction.js";

type BranchCut = NonNullable<Awaited<ReturnType<PostgreSqlBranchTimelines["readHistoryCut"]>>>;
type ScheduleKey = Pick<InspectedSchedule, "scheduleId" | "idempotencyKey">;

/** A materialized partition owns its schedule history, including replacements and retired rows. */
async function branchSchedules(
  client: PostgreSqlClient,
  cut: BranchCut,
  authorization: RuntimeAuthorizationContext,
  scope: RuntimeAuthorizationScope,
  entry: ScheduleKey | { readonly commandId: CommandId },
): Promise<readonly InspectedSchedule[]> {
  if (
    authorization.principalId !== cut.principalId ||
    authorization.tenantId !== scope.tenantId ||
    !authorization.privacyCeiling.allowedCategories.includes("public_scene") ||
    scope.tenantId !== cut.scope.tenantId ||
    scope.worldId !== cut.scope.worldId ||
    scope.timelineId !== cut.scope.timelineId ||
    scope.spaceId !== cut.scope.spaceId
  )
    return [];
  const command = "commandId" in entry;
  const selector = command
    ? "$6 IN (schedule.scheduled_by_command_id,schedule.completed_by_command_id)"
    : "schedule.schedule_id=$6 AND schedule.idempotency_key=$7";
  const result = await withClientTransaction(
    client,
    { authorization, begin: "BEGIN READ ONLY" },
    () =>
      client.query(
        `SELECT schedule.schedule_id,schedule.idempotency_key,schedule.kind,schedule.due_at::text AS due_at,
            schedule.status,schedule.scheduled_by_command_id,schedule.completed_by_command_id
       FROM clockgrove.timeline_partitions head
       LEFT JOIN clockgrove.partition_schedules schedule
         ON head.tenant_id=schedule.tenant_id AND head.world_id=schedule.world_id
           AND head.timeline_id=schedule.timeline_id AND head.space_id=schedule.space_id
           AND head.partition_id=schedule.partition_id AND ${selector}
       WHERE head.tenant_id=$1 AND head.world_id=$2 AND head.timeline_id=$3 AND head.space_id=$4 AND head.partition_id=$5
       `,
        [
          scope.tenantId,
          scope.worldId,
          scope.timelineId,
          scope.spaceId,
          cut.partitionId,
          ...(command ? [entry.commandId] : [entry.scheduleId, entry.idempotencyKey]),
        ],
      ),
  );
  if (!result.rows.length) return cut.pendingSchedules(entry);
  if ((result.rows[0] as { schedule_id: string | null }).schedule_id === null) return [];
  return result.rows.map(decodeScheduleLinkRow);
}

/** Resolve the branch occurrence directly, then let the caller admit both command endpoints. */
export async function readBranchInspectionSchedule(
  client: PostgreSqlClient,
  branches: Pick<PostgreSqlBranchTimelines, "readHistoryCut">,
  authorization: RuntimeAuthorizationContext,
  scope: RuntimeAuthorizationScope,
  entry: ScheduleKey,
): Promise<InspectedSchedule | undefined> {
  const cut = await branches.readHistoryCut(authorization, scope);
  if (!cut) return undefined;
  const [row] = await branchSchedules(client, cut, authorization, scope, entry);
  return row;
}

function compareText(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/** All branch occurrences still attributed to a command, as origin or completion. */
export async function readBranchCommandSchedules(
  client: PostgreSqlClient,
  cut: BranchCut,
  authorization: RuntimeAuthorizationContext,
  scope: RuntimeAuthorizationScope,
  commandId: CommandId,
): Promise<readonly InspectedSchedule[]> {
  const rows = await branchSchedules(client, cut, authorization, scope, { commandId });
  return [...rows].sort(
    (left, right) =>
      Number(left.dueAt - right.dueAt) ||
      compareText(left.scheduleId, right.scheduleId) ||
      compareText(left.idempotencyKey, right.idempotencyKey),
  );
}
