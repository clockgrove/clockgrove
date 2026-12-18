import { decodeBrowserScope, MAX_RUN_SEARCH_PAGE } from "@clockgrove/contracts";
import { z } from "@clockgrove/model-gateway";
import type { PostgreSqlClient } from "@clockgrove/persistence";
import { assertIdLengths } from "./inspector.js";

const id = z
  .string()
  .min(1)
  .refine((value) => !value.includes("\0"));
const milliseconds = z.number().int().nonnegative().max(8_640_000_000_000_000); // ECMAScript Date range
const search = z.strictObject({
  version: z.literal(1),
  tenantId: id,
  worldId: id,
  timelineId: id,
  spaceId: id,
  feature: z.literal("decision").optional(),
  traceId: id.optional(),
  commandId: id.optional(),
  runId: id.optional(),
  fromMs: milliseconds.optional(),
  toMs: milliseconds.optional(),
  cursor: z
    .strictObject({
      recordedAt: z.iso.datetime({ precision: 6 }).refine((stamp) => !stamp.startsWith("0000-")),
      callId: id,
    })
    .optional(),
  limit: z.number().int().min(1).max(MAX_RUN_SEARCH_PAGE).default(MAX_RUN_SEARCH_PAGE),
});

export function decodeModelCallSearch(value: unknown) {
  const {
    version: _version,
    tenantId,
    worldId,
    timelineId,
    spaceId,
    ...filters
  } = search.parse(value);
  const scope = decodeBrowserScope({ tenantId, worldId, timelineId, spaceId });
  const { traceId, commandId, runId, cursor, fromMs, toMs } = filters;
  assertIdLengths([
    ...Object.values(scope),
    ...[traceId, commandId, runId, cursor?.callId].filter((s) => s !== undefined),
  ]);
  if (fromMs !== undefined && toMs !== undefined && fromMs >= toMs)
    throw new Error("empty model call time window");
  return { scope, ...filters };
}

export type ModelCallSearch = ReturnType<typeof decodeModelCallSearch>;

/** A command proposed by this turn is recorded after the model returns. Preserve the gateway's
 * command when present, otherwise follow the run's command step as the run inspector does. */
export async function searchModelCalls(client: PostgreSqlClient, input: ModelCallSearch) {
  const { scope, traceId, commandId, runId, fromMs, toMs, cursor, limit } = input;
  const result = await client.query(
    `SELECT c.tenant_id AS "tenantId", c.world_id AS "worldId", c.session_id AS "sessionId",
            c.actor_id AS "actorId", c.run_id AS "runId", c.trace_id AS "traceId",
            c.call_id AS "callId", c.evidence,
            COALESCE(c.command_id, proposal.command_id) AS "commandId",
            to_char(c.recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "recordedAt"
       FROM clockgrove.model_calls c
       JOIN clockgrove.agent_runs r USING (tenant_id, world_id, run_id)
       LEFT JOIN LATERAL (
         SELECT command.command_id
           FROM clockgrove.agent_runs attempt
           JOIN clockgrove.run_steps command USING (tenant_id, run_id, session_id)
          WHERE c.command_id IS NULL AND command.command_id IS NOT NULL
            AND attempt.tenant_id = r.tenant_id AND attempt.session_id = r.session_id
            AND attempt.input_message_id = r.input_message_id
            AND (attempt.run_id = r.run_id OR EXISTS (
              SELECT 1 FROM clockgrove.run_steps origin
                JOIN clockgrove.run_steps reused USING (tenant_id, session_id, output_artifact_id)
               WHERE origin.tenant_id = c.tenant_id AND origin.run_id = c.run_id
                 AND reused.run_id = attempt.run_id AND reused.model_calls = 0
                 AND origin.kind = 'model_attempt' AND reused.kind = 'model_attempt'
            ))
          ORDER BY (attempt.run_id = r.run_id) DESC, attempt.started_at, attempt.run_id, command.step
          LIMIT 1
       ) proposal ON true
      WHERE c.evidence IS NOT NULL AND c.tenant_id = $1 AND c.world_id = $2 AND r.timeline_id = $3 AND r.space_id = $4
        AND ($5::text IS NULL OR c.trace_id = $5)
        AND ($6::text IS NULL OR COALESCE(c.command_id, proposal.command_id) = $6)
        AND ($7::text IS NULL OR c.run_id = $7)
        AND ($8::double precision IS NULL OR c.recorded_at >= to_timestamp($8 / 1000))
        AND ($9::double precision IS NULL OR c.recorded_at < to_timestamp($9 / 1000))
        AND ($10::timestamptz IS NULL OR (c.recorded_at,c.call_id) < ($10,$11))
      ORDER BY c.recorded_at DESC,c.call_id DESC LIMIT $12`,
    [
      scope.tenantId,
      scope.worldId,
      scope.timelineId,
      scope.spaceId,
      traceId ?? null,
      commandId ?? null,
      runId ?? null,
      fromMs ?? null,
      toMs ?? null,
      cursor?.recordedAt ?? null,
      cursor?.callId ?? null,
      limit + 1,
    ],
  );
  // Keep PostgreSQL microseconds in the cursor even though protocol timestamps use milliseconds.
  const rows = result.rows as readonly {
    tenantId: string;
    worldId: string;
    sessionId: string;
    actorId: string;
    runId: string;
    traceId: string;
    commandId: string | null;
    recordedAt: string;
    callId: string;
    evidence: Record<string, unknown>;
  }[];
  const last = rows.length > limit ? rows[limit - 1] : undefined;
  return {
    calls: rows.slice(0, limit).map(({ recordedAt, evidence, ...identity }) => ({
      ...evidence,
      ...identity,
      recordedAtMs: Date.parse(recordedAt),
    })),
    nextCursor: last ? { recordedAt: last.recordedAt, callId: last.callId } : null,
  };
}

export type ModelCallPage =
  | Awaited<ReturnType<typeof searchModelCalls>>
  | Awaited<ReturnType<typeof import("./decision-evidence.js").searchDecisionCalls>>;
