import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import {
  RULE_FIRING_CHILD_PAGE,
  type RuleFiringEvaluation,
  type RuleFiringReadRequest,
  type RuleFiringView,
} from "@clockgrove/contracts";
import type { RuleFiringDraft } from "./postgres-rule-firings.js";
import {
  decodeReceiptRow,
  type PostgreSqlClient,
  withClientTransaction,
} from "./postgres-transaction.js";

/** Match the graph inspector's SQL deadline for a traversal read. */
const RULE_FIRING_READ_DEADLINE_MS = 2_000;

export class RuleFiringNotFoundError extends Error {
  override readonly name = "RuleFiringNotFoundError";
  constructor() {
    super("rule firing not found in the requested scope");
  }
}

export class RuleFiringReadDeadlineError extends Error {
  override readonly name = "RuleFiringReadDeadlineError";
  constructor() {
    super("rule firing read deadline exceeded");
  }
}

/** Reads one firing, its receipt and a child page in the requested partition under the caller's RLS. */
export async function readRuleFiring(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  input: RuleFiringReadRequest,
): Promise<RuleFiringView> {
  const { tenantId, worldId, timelineId, spaceId } = input.scope;
  const scene = authorization.privacyCeiling.allowedCategories.includes("public_scene");
  try {
    return await withClientTransaction(
      client,
      {
        settings: { statement_timeout: String(RULE_FIRING_READ_DEADLINE_MS) },
        authorization,
        begin: "BEGIN READ ONLY",
      },
      async () => {
        const result = await client.query(
          `SELECT firing.firing_id AS "ruleFiringId",
                firing.rule_id AS "ruleId",
                firing.rule_version AS "ruleVersion",
                firing.trigger_command_id AS "triggerCommandId",
                firing.simulation_time::text AS "simulationTime",
                firing.depth, firing.trigger, firing.evidence, firing.intent,
                firing.command_id AS "commandId", firing.disposition, firing.reason,
                CASE WHEN receipt.command_id IS NOT NULL THEN jsonb_build_object(
                  'provenance', receipt.provenance,
                  'tenant_id', receipt.tenant_id,
                  'command_id', receipt.command_id,
                  'request_hash', receipt.request_hash,
                  'status', receipt.status,
                  'target_address', receipt.target_address,
                  'attribution', receipt.attribution,
                  'action_id', receipt.action_id,
                  'correlation_id', receipt.correlation_id,
                  'trace_id', receipt.trace_id,
                  'causation_id', receipt.causation_id,
                  'expected', receipt.expected,
                  'authority_decision_id', receipt.authority_decision_id,
                  'canonical_event_ids', receipt.canonical_event_ids,
                  'result', CASE WHEN $8::boolean THEN receipt.result END,
                  'created_at', to_char(receipt.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                  'committed_at', to_char(receipt.committed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                  'failed_at', to_char(receipt.failed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                ) END AS receipt,
                ARRAY(
                  SELECT child.firing_id FROM clockgrove.rule_firings AS child
                  WHERE receipt.status = 'committed'
                    AND child.tenant_id = firing.tenant_id AND child.world_id = firing.world_id
                    AND child.timeline_id = firing.timeline_id AND child.partition_id = firing.partition_id
                    AND child.trigger_command_id = receipt.command_id
                    AND child.firing_id > coalesce($6::text, '')
                  ORDER BY child.firing_id LIMIT $7
                ) AS "childFiringIds"
         FROM clockgrove.rule_firings AS firing
         JOIN clockgrove.timeline_partitions AS partition
           ON partition.tenant_id = firing.tenant_id AND partition.world_id = firing.world_id
           AND partition.timeline_id = firing.timeline_id AND partition.partition_id = firing.partition_id
           AND partition.space_id = $4
         LEFT JOIN clockgrove.command_receipts AS receipt
           ON receipt.tenant_id = firing.tenant_id AND receipt.command_id = firing.command_id
           AND receipt.target_address->>'worldId' = firing.world_id
           AND receipt.target_address->>'timelineId' = firing.timeline_id
           AND receipt.routed_space_id = partition.space_id
         WHERE firing.tenant_id = $1 AND firing.world_id = $2 AND firing.timeline_id = $3
           AND firing.firing_id = $5`,
          [
            tenantId,
            worldId,
            timelineId,
            spaceId,
            input.ruleFiringId,
            input.after ?? null,
            RULE_FIRING_CHILD_PAGE + 1,
            scene,
          ],
        );
        type Row = Omit<RuleFiringView, "version" | "commandReceipt" | "after" | "evidence"> & {
          readonly receipt: unknown;
          readonly evidence: RuleFiringDraft["evidence"] & { readonly ordinal: number };
        };
        const row = result.rows[0] as Row | undefined;
        if (row === undefined) throw new RuleFiringNotFoundError();
        const { receipt, childFiringIds: ids, evidence, ...firing } = row;
        const { evaluation, ...recordedEvidence } = evidence;
        const childFiringIds = ids.slice(0, RULE_FIRING_CHILD_PAGE);
        let commandReceipt: RuleFiringView["commandReceipt"] = null;
        if (receipt !== null) {
          const {
            committedEventIds: _events,
            result: body,
            ...metadata
          } = decodeReceiptRow(receipt);
          commandReceipt = {
            ...metadata,
            ...(scene && body !== undefined ? { result: body } : {}),
          };
        }
        return {
          version: 1,
          ...firing,
          evidence: {
            ...recordedEvidence,
            evaluation: JSON.parse(evaluation) as RuleFiringEvaluation,
          },
          commandReceipt,
          childFiringIds,
          after: ids.length > RULE_FIRING_CHILD_PAGE ? (childFiringIds.at(-1) ?? null) : null,
        };
      },
    );
  } catch (error) {
    if ((error as { code?: unknown }).code === "57014") throw new RuleFiringReadDeadlineError();
    throw error;
  }
}
