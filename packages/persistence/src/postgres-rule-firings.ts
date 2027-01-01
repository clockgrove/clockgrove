import {
  continuationChunkOf,
  continuationCommandId,
  decodeCanonicalNode,
  plainValue,
  type RuleControl,
  type RuntimeAuthorizationContext,
} from "@clockgrove/application";
import { type CommandId, decodeOpaqueId, type RuleFiringView } from "@clockgrove/contracts";
import type { AuthoredRuleChange } from "@clockgrove/domain";

import type { PostgreSqlClient } from "./postgres-transaction.js";
import { withClientTransaction } from "./postgres-transaction.js";
import { lineName } from "./postgres-undo.js";

function decodeAuthoredChange(row: unknown): AuthoredRuleChange {
  return (
    plainValue(decodeCanonicalNode((row as { event: unknown }).event)) as {
      payload: AuthoredRuleChange;
    }
  ).payload;
}

/** The world partition a rule pass covers. */
export interface RulePassScope {
  readonly tenantId: string;
  readonly worldId: string;
  readonly timelineId: string;
  readonly partitionId: string;
}

/** Where the partition's rule pass stands: the last partition sequence it evaluated, and its carry. */
export interface RulePassCursor {
  readonly coveredSequence: bigint;
  /** What the next pass needs of this one (the rules' cooldowns), as JSON. */
  readonly carry: Readonly<Record<string, unknown>>;
}

/** One firing as the pass records it: pending with its rule command's ID, or suppressed. */
export interface RuleFiringDraft {
  readonly firingId: string;
  readonly ruleId: string;
  readonly ruleVersion: number;
  readonly triggerCommandId: string;
  readonly simulationTime: bigint;
  readonly depth: number;
  readonly trigger: Readonly<Record<string, unknown>>;
  readonly evidence: Omit<RuleFiringView["evidence"], "ordinal" | "evaluation"> & {
    readonly evaluation: string;
  };
  readonly intent: Readonly<Record<string, unknown>> | null;
  readonly commandId: string | null;
  readonly disposition: "pending" | "suppressed";
  readonly reason: string | null;
}

/** A recorded firing whose command has not been settled. */
export interface PendingRuleFiring {
  readonly firingId: string;
  readonly triggerCommandId: string;
  readonly commandId: string;
  readonly trigger: Readonly<Record<string, unknown>>;
  readonly intent: Readonly<Record<string, unknown>>;
}

const text = (row: Record<string, unknown>, key: string): string => {
  const value = row[key];
  if (typeof value !== "string") throw new TypeError(`PostgreSQL returned a malformed ${key}`);
  return value;
};

/**
 * The rule pass's writes over `clockgrove.rule_firings` and `clockgrove.rule_pass_cursors` (issue
 * 526). The caller is the world's system principal; the database admits a firing only for that
 * principal citing its trigger's committed receipt in the same world and timeline, and settles it only
 * from its own command's terminal receipt.
 */
export class PostgreSqlRuleFiringStore {
  constructor(private readonly client: PostgreSqlClient) {}

  /** Last world setting and last setting for each declared rule at the triggering transition. */
  async controlsAt(
    authorization: RuntimeAuthorizationContext,
    scope: RulePassScope,
    ruleIds: readonly string[],
    position: bigint | undefined,
    covered: bigint,
  ): Promise<readonly RuleControl[]> {
    return withClientTransaction(
      this.client,
      { begin: "BEGIN READ ONLY", authorization },
      async () => {
        const result = await this.client.query(
          `SELECT control.payload->>'ruleId' AS rule_id, (control.payload->>'enabled')::boolean AS enabled
           FROM unnest($4::text[]) AS target(rule_id)
           CROSS JOIN LATERAL (
             SELECT payload FROM clockgrove.events
              WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3
                AND event_type = 'RuleControlChanged' AND coalesce(payload->>'ruleId', '') = target.rule_id
                AND journal_position <= coalesce($5::bigint, (
                  SELECT journal_position FROM clockgrove.events
                   WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3
                     AND partition_id = $6 AND partition_sequence = $7
                ))
              ORDER BY journal_position DESC LIMIT 1
           ) AS control`,
          [
            scope.tenantId,
            scope.worldId,
            scope.timelineId,
            ["", ...new Set(ruleIds)],
            position?.toString() ?? null,
            scope.partitionId,
            covered.toString(),
          ],
        );
        return result.rows.map((row) => {
          const { rule_id: ruleId, enabled } = row as { rule_id: string | null; enabled: boolean };
          return { ruleId, enabled };
        });
      },
    );
  }

  /** Latest definition on the parent as of the verified, per-partition fork cut. */
  async authoredRulesAtCut(
    authorization: RuntimeAuthorizationContext,
    scope: Pick<RulePassScope, "tenantId" | "worldId" | "timelineId">,
    heads: readonly { partitionId: string; headSequence: string }[],
  ): Promise<readonly AuthoredRuleChange[]> {
    return withClientTransaction(
      this.client,
      { begin: "BEGIN READ ONLY", authorization },
      async () => {
        const result = await this.client.query(
          `SELECT DISTINCT ON (e.payload->>'ruleId') e.payload->'kernelEvent' AS event
           FROM clockgrove.events e
           JOIN jsonb_to_recordset($4::jsonb) cut("partitionId" text, "headSequence" bigint)
             ON e.partition_id=cut."partitionId" AND e.partition_sequence<=cut."headSequence"
          WHERE (e.tenant_id,e.world_id,e.timeline_id)=($1,$2,$3) AND e.event_type='rule.authored'
          ORDER BY e.payload->>'ruleId', e.journal_position DESC`,
          [
            scope.tenantId,
            scope.worldId,
            scope.timelineId,
            JSON.stringify(
              heads.map(({ partitionId, headSequence }) => ({ partitionId, headSequence })),
            ),
          ],
        );
        return result.rows.map(decodeAuthoredChange);
      },
    );
  }

  /** Latest authored revision per rule strictly before the triggering command on this timeline. */
  async authoredRulesBefore(
    authorization: RuntimeAuthorizationContext,
    scope: RulePassScope,
    position: bigint | undefined,
    firstSequence: bigint,
  ): Promise<readonly AuthoredRuleChange[]> {
    return withClientTransaction(
      this.client,
      { begin: "BEGIN READ ONLY", authorization },
      async () => {
        const result = await this.client.query(
          `SELECT DISTINCT ON (payload->>'ruleId') payload->'kernelEvent' AS event
         FROM clockgrove.events WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3
            AND event_type='rule.authored' AND journal_position < coalesce($4::bigint,(
              SELECT journal_position FROM clockgrove.events WHERE tenant_id=$1 AND world_id=$2
                AND timeline_id=$3 AND partition_id=$5 AND partition_sequence=$6))
         ORDER BY payload->>'ruleId',journal_position DESC`,
          [
            scope.tenantId,
            scope.worldId,
            scope.timelineId,
            position?.toString() ?? null,
            scope.partitionId,
            firstSequence.toString(),
          ],
        );
        return result.rows.map(decodeAuthoredChange);
      },
    );
  }

  /**
   * Where a pass starts: the name of the line of history the timeline is on (its id, until players take
   * an act back) and the partition's cursor, undefined before its first pass. One statement reads both,
   * so `record` finds out whether anything read since was taken back.
   */
  async start(
    authorization: RuntimeAuthorizationContext,
    scope: RulePassScope,
  ): Promise<{ readonly line: string; readonly cursor: RulePassCursor | undefined }> {
    return withClientTransaction(
      this.client,
      { begin: "BEGIN READ ONLY", authorization },
      async () => {
        const result = await this.client.query(
          `SELECT line.line::text AS line, at.covered_sequence::text AS covered_sequence, at.carry
           FROM (SELECT 1) AS one
           LEFT JOIN clockgrove.undo_lines AS line ON line.tenant_id = $1 AND line.timeline_id = $2
           LEFT JOIN clockgrove.rule_pass_cursors AS at
             ON at.tenant_id = $1 AND at.timeline_id = $2 AND at.partition_id = $3`,
          [scope.tenantId, scope.timelineId, scope.partitionId],
        );
        const row = result.rows[0] as Record<string, unknown>;
        return {
          line: lineName(scope.timelineId, row.line as string | null),
          cursor:
            row.covered_sequence === null
              ? undefined
              : {
                  coveredSequence: BigInt(text(row, "covered_sequence")),
                  carry: row.carry as Record<string, unknown>,
                },
        };
      },
    );
  }

  /** The partition's cursor; undefined before its first pass. */
  async cursor(
    authorization: RuntimeAuthorizationContext,
    scope: RulePassScope,
  ): Promise<RulePassCursor | undefined> {
    return (await this.start(authorization, scope)).cursor;
  }

  /**
   * In one transaction: holds off an undo and locks the cursor row (initializing it from the partition baseline when
   * absent). When the timeline is no longer on `line`, or the cursor's sequence or carry differs from `from`, writes
   * nothing and answers "moved". Otherwise records each firing once
   * (a firing ID already stored is left as it is), moves the cursor to `to` with `carry` and answers
   * "recorded". The firings keep their order (`ordinal` in their evidence) for `pending`.
   */
  async record(
    authorization: RuntimeAuthorizationContext,
    scope: RulePassScope,
    line: string,
    from: RulePassCursor,
    to: bigint,
    carry: Readonly<Record<string, unknown>>,
    firings: readonly RuleFiringDraft[],
  ): Promise<"recorded" | "moved"> {
    if (to < from.coveredSequence)
      throw new RangeError("the rule pass cursor does not move backward");
    return withClientTransaction(this.client, { authorization }, async () => {
      const admission = await this.client.query(
        `SELECT clockgrove.hold_line($1,$3)::text AS line,
                clockgrove.admit_preview_activity($1,$2,$3) AS active`,
        [scope.tenantId, scope.worldId, scope.timelineId],
      );
      const held = admission.rows[0] as { line: string | null; active: boolean | null };
      if (held.active !== true || lineName(scope.timelineId, held.line) !== line) return "moved";
      await this.client.query(
        `INSERT INTO clockgrove.rule_pass_cursors (tenant_id, world_id, timeline_id, partition_id, covered_sequence, carry)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)
         ON CONFLICT (tenant_id, timeline_id, partition_id) DO NOTHING`,
        [
          scope.tenantId,
          scope.worldId,
          scope.timelineId,
          scope.partitionId,
          from.coveredSequence.toString(),
          JSON.stringify(from.carry),
        ],
      );
      const locked = await this.client.query(
        `SELECT 1 FROM clockgrove.rule_pass_cursors
          WHERE tenant_id = $1 AND timeline_id = $2 AND partition_id = $3
            AND covered_sequence = $4::bigint AND carry = $5::jsonb FOR UPDATE`,
        [
          scope.tenantId,
          scope.timelineId,
          scope.partitionId,
          from.coveredSequence.toString(),
          JSON.stringify(from.carry),
        ],
      );
      if (locked.rows.length === 0) return "moved";
      if (firings.length > 0)
        await this.client.query(
          `INSERT INTO clockgrove.rule_firings (
             tenant_id, world_id, timeline_id, partition_id, firing_id, rule_id, rule_version,
             trigger_command_id, simulation_time, depth, trigger, evidence, intent, command_id,
             disposition, reason, principal_id, settled_at)
           SELECT $1, $2, $3, $4, firing.firing_id, firing.rule_id, firing.rule_version,
                  firing.trigger_command_id, firing.simulation_time::bigint, firing.depth,
                  firing.trigger, firing.evidence, firing.intent, firing.command_id,
                  firing.disposition, firing.reason, $5,
                  CASE WHEN firing.disposition = 'pending' THEN NULL ELSE statement_timestamp() END
             FROM jsonb_to_recordset($6::jsonb) AS firing (
                  firing_id text, rule_id text, rule_version integer, trigger_command_id text,
                  simulation_time text, depth integer, trigger jsonb, evidence jsonb, intent jsonb,
                  command_id text, disposition text, reason text)
           ON CONFLICT (tenant_id, firing_id) DO NOTHING`,
          [
            scope.tenantId,
            scope.worldId,
            scope.timelineId,
            scope.partitionId,
            authorization.principalId,
            JSON.stringify(
              firings.map((firing, ordinal) => ({
                firing_id: firing.firingId,
                rule_id: firing.ruleId,
                rule_version: firing.ruleVersion,
                trigger_command_id: firing.triggerCommandId,
                simulation_time: firing.simulationTime.toString(),
                depth: firing.depth,
                trigger: firing.trigger,
                evidence: { ...firing.evidence, ordinal },
                intent: firing.intent,
                command_id: firing.commandId,
                disposition: firing.disposition,
                reason: firing.reason,
              })),
            ),
          ],
        );
      await this.client.query(
        `UPDATE clockgrove.rule_pass_cursors
            SET covered_sequence = $4::bigint, carry = $5::jsonb, updated_at = DEFAULT
          WHERE tenant_id = $1 AND timeline_id = $2 AND partition_id = $3`,
        [scope.tenantId, scope.timelineId, scope.partitionId, to.toString(), JSON.stringify(carry)],
      );
      return "recorded";
    });
  }

  /** The partition's pending firings, oldest first, in the order each pass recorded them. */
  async pending(
    authorization: RuntimeAuthorizationContext,
    scope: RulePassScope,
    limit: number,
  ): Promise<readonly PendingRuleFiring[]> {
    return withClientTransaction(
      this.client,
      { begin: "BEGIN READ ONLY", authorization },
      async () => {
        const result = await this.client.query(
          `SELECT firing_id, trigger_command_id, command_id, trigger, intent FROM clockgrove.rule_firings
          WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3 AND partition_id = $4
            AND disposition = 'pending' AND clockgrove.admit_preview_activity($1,$2,$3)
          ORDER BY recorded_at, (evidence->>'ordinal')::integer, firing_id
          LIMIT $5`,
          [scope.tenantId, scope.worldId, scope.timelineId, scope.partitionId, limit],
        );
        return (result.rows as Record<string, unknown>[]).map((row) => ({
          firingId: text(row, "firing_id"),
          triggerCommandId: text(row, "trigger_command_id"),
          commandId: text(row, "command_id"),
          trigger: row.trigger as Record<string, unknown>,
          intent: row.intent as Record<string, unknown>,
        }));
      },
    );
  }

  /**
   * Settles a pending firing from its command's terminal receipt: `committed`, or `refused` with the
   * refusal's code. A firing already settled is left as it is; answers whether this call settled it.
   */
  async settle(
    authorization: RuntimeAuthorizationContext,
    tenantId: string,
    firingId: string,
    disposition: "committed" | "refused",
    reason: string | null,
  ): Promise<boolean> {
    return withClientTransaction(this.client, { authorization }, async () => {
      const result = await this.client.query(
        `UPDATE clockgrove.rule_firings
            SET disposition = $3, reason = $4, settled_at = statement_timestamp()
          WHERE tenant_id = $1 AND firing_id = $2 AND disposition = 'pending'
            AND clockgrove.admit_preview_activity(tenant_id,world_id,timeline_id)
         RETURNING firing_id`,
        [tenantId, firingId, disposition, reason],
      );
      return result.rows.length === 1;
    });
  }

  /**
   * A command's terminal receipt, found by its request ID: its status and result value, or
   * undefined while it is undecided or was never submitted.
   */
  async receipt(
    authorization: RuntimeAuthorizationContext,
    tenantId: string,
    commandId: string,
    includeType = false,
  ): Promise<
    | {
        readonly status: "committed" | "rejected";
        readonly result: unknown;
        readonly type?: string;
      }
    | undefined
  > {
    return withClientTransaction(
      this.client,
      { begin: "BEGIN READ ONLY", authorization },
      async () => {
        const result = await this.client.query(
          `SELECT status, result->'value' AS result,
                CASE WHEN $3 THEN convert_from(command_bytes, 'UTF8') END AS bytes
           FROM clockgrove.command_receipts
          WHERE tenant_id = $1 AND command_id = $2 AND status IN ('committed', 'rejected')`,
          [tenantId, commandId, includeType],
        );
        const row = result.rows[0] as Record<string, unknown> | undefined;
        if (row === undefined) return undefined;
        let type: string | undefined;
        if (includeType) {
          const [, node] = JSON.parse(text(row, "bytes")) as [string, unknown];
          const stored = decodeCanonicalNode(node) as { type?: string; command?: { type: string } };
          type = stored.command?.type ?? stored.type;
        }
        return {
          status: text(row, "status") as "committed" | "rejected",
          result: row.result,
          ...(type === undefined ? {} : { type }),
        };
      },
    );
  }

  /**
   * The terminal receipt of a chunk of an unfinished command, which undos may have had run more than
   * once: the last one's, or undefined while the partition has yet to run it, or run it again.
   */
  async chunkReceipt(
    authorization: RuntimeAuthorizationContext,
    scope: RulePassScope,
    commandId: string,
  ): Promise<
    | {
        readonly commandId: CommandId;
        readonly status: "committed" | "rejected";
        readonly result: unknown;
      }
    | undefined
  > {
    const next = continuationChunkOf(commandId);
    if (next === undefined) throw new TypeError("a held rule group waits for a chunk");
    return withClientTransaction(
      this.client,
      { begin: "BEGIN READ ONLY", authorization },
      async () => {
        const result = await this.client.query(
          `SELECT run.command_id, run.status, run.result->'value' AS result,
                (SELECT continuation_command_id FROM clockgrove.partition_states
                  WHERE tenant_id = $1 AND timeline_id = $2 AND partition_id = $3) AS open
           FROM generate_series(coalesce((SELECT line FROM clockgrove.undo_lines
                  WHERE tenant_id = $1 AND timeline_id = $2), 0), 0, -1) AS ran(line)
           JOIN clockgrove.command_receipts AS run ON run.tenant_id = $1
            AND run.command_id = $4 || CASE ran.line WHEN 0 THEN '' ELSE '/' || ran.line END
          WHERE run.status IN ('committed', 'rejected')
          ORDER BY ran.line DESC LIMIT 1`,
          [
            scope.tenantId,
            scope.timelineId,
            scope.partitionId,
            continuationCommandId(next.origin, next.chunk),
          ],
        );
        const row = result.rows[0] as Record<string, unknown> | undefined;
        if (row === undefined) return undefined;
        const open = row.open === null ? undefined : continuationChunkOf(text(row, "open"));
        // What waits at this chunk or before it has not run it: the receipt is of a line left behind.
        if (open?.origin === next.origin && open.chunk <= next.chunk && row.open !== row.command_id)
          return undefined;
        return {
          commandId: decodeOpaqueId(text(row, "command_id"), "CommandId"),
          status: text(row, "status") as "committed" | "rejected",
          result: row.result,
        };
      },
    );
  }

  /** The space whose owner serializes the partition's commands. */
  async spaceOf(
    authorization: RuntimeAuthorizationContext,
    scope: RulePassScope,
  ): Promise<string | undefined> {
    return withClientTransaction(
      this.client,
      { begin: "BEGIN READ ONLY", authorization },
      async () => {
        const result = await this.client.query(
          `SELECT space_id FROM clockgrove.timeline_partitions
          WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3 AND partition_id = $4`,
          [scope.tenantId, scope.worldId, scope.timelineId, scope.partitionId],
        );
        const row = result.rows[0] as Record<string, unknown> | undefined;
        return row === undefined ? undefined : text(row, "space_id");
      },
    );
  }

  /** The causal depth of a recorded firing, read for the transition its command caused. */
  async depth(
    authorization: RuntimeAuthorizationContext,
    tenantId: string,
    firingId: string,
  ): Promise<number | undefined> {
    return withClientTransaction(
      this.client,
      { begin: "BEGIN READ ONLY", authorization },
      async () => {
        const result = await this.client.query(
          `SELECT depth FROM clockgrove.rule_firings WHERE tenant_id = $1 AND firing_id = $2`,
          [tenantId, firingId],
        );
        const row = result.rows[0] as { depth?: unknown } | undefined;
        return typeof row?.depth === "number" ? row.depth : undefined;
      },
    );
  }
}
