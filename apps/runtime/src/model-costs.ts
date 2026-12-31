import {
  AuthorizationRefusedError,
  type RuntimeAuthorizationContext,
  type WorldAuthorizationPort,
} from "@clockgrove/application";
import { decodeBrowserScope, decodeOpaqueId } from "@clockgrove/contracts";
import { z } from "@clockgrove/model-gateway";
import { type PostgreSqlClient, withClientTransaction } from "@clockgrove/persistence";
import { type CostRow, type CostTotals, costTotals } from "./cost-totals.js";
import { assertIdLengths, INSPECT_GRANT } from "./inspector.js";

const milliseconds = z.number().int().nonnegative().max(8_640_000_000_000_000); // ECMAScript Date range
const request = z.strictObject({
  version: z.literal(1),
  tenantId: z.string(),
  worldId: z.string(),
  timelineId: z.string(),
  spaceId: z.string(),
  fromMs: milliseconds,
  toMs: milliseconds,
  groupBy: z.enum(["world", "day"]),
});

export function decodeModelCostQuery(value: unknown) {
  const { version: _version, fromMs, toMs, groupBy, ...ids } = request.parse(value);
  const scope = decodeBrowserScope(ids);
  assertIdLengths(Object.values(scope));
  if (fromMs >= toMs) throw new Error("empty model cost time window");
  return { scope, fromMs, toMs, groupBy };
}
export type ModelCostQuery = ReturnType<typeof decodeModelCostQuery>;

export class ModelCostAccessRefused extends AuthorizationRefusedError {}

export async function inspectionSpaces(
  client: PostgreSqlClient,
  reader: WorldAuthorizationPort,
  authorization: RuntimeAuthorizationContext,
  scope: ModelCostQuery["scope"],
) {
  const { tenantId, worldId, timelineId } = scope;
  const spaces = await withClientTransaction(
    client,
    { authorization },
    async () =>
      (
        await client.query(
          `SELECT DISTINCT space_id FROM clockgrove.timeline_partitions
       WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3`,
          [tenantId, worldId, timelineId],
        )
      ).rows as { space_id: string }[],
  );
  const allowed = new Set([scope.spaceId]);
  for (const row of spaces) {
    const spaceId = decodeOpaqueId(row.space_id, "SpaceId");
    if (allowed.has(spaceId)) continue;
    const member = await reader.resolveWorld(authorization.principalId, { ...scope, spaceId });
    if (
      !member ||
      member.banned ||
      !member.grants.some((grant) => grant === INSPECT_GRANT) ||
      !member.privacyCeiling.allowedCategories.includes("operator_evidence")
    )
      throw new ModelCostAccessRefused("world inspection refused");
    allowed.add(spaceId);
  }
  return allowed;
}

export type ModelCostResult = CostTotals & { clientReports?: CostTotals };

export async function queryModelCosts(
  client: PostgreSqlClient,
  reader: WorldAuthorizationPort,
  authorization: RuntimeAuthorizationContext,
  { scope, fromMs, toMs, groupBy }: ModelCostQuery,
): Promise<ModelCostResult> {
  const { tenantId, worldId, timelineId } = scope;
  const allowed = await inspectionSpaces(client, reader, authorization, scope);
  const { rows } = await withClientTransaction(client, { authorization }, () =>
    client.query(
      `${modelCallsSql("detail")}
     SELECT CASE WHEN $7 THEN to_char(recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD') ELSE '' END AS day,
       actor_id AS "actorId",feature,reported,
       sum(made)::text AS calls,coalesce(sum(made) FILTER (WHERE cost IS NULL),0)::text AS "unknownCalls",
       coalesce(sum(cost),0)::text AS "knownCostMicrousd",
       coalesce(sum(input),0)::text AS "inputTokens",coalesce(sum(output),0)::text AS "outputTokens",
       coalesce(sum(cached),0)::text AS "cachedInputTokens",coalesce(sum(written),0)::text AS "cacheWriteInputTokens",
       coalesce(sum(reasoning),0)::text AS "reasoningTokens"
     FROM sources
     WHERE recorded_at>=to_timestamp($5::double precision/1000) AND recorded_at<to_timestamp($6::double precision/1000)
     GROUP BY 1,2,3,4`,
      [tenantId, worldId, timelineId, [...allowed], fromMs, toMs, groupBy === "day"],
    ),
  );
  const sources = rows as (CostRow & { reported: boolean })[];
  const reports = sources.filter((row) => row.reported);
  const totals = costTotals(sources, groupBy);
  return reports.length ? { ...totals, clientReports: costTotals(reports, groupBy) } : totals;
}

// $1 is the tenant. The page supplies each live timeline by a lateral join.
// Detail also restricts calls to the spaces the reader could inspect.
export function modelCallsSql(view: "page" | "detail") {
  const detail = view === "detail";
  const world = detail ? "$2" : "child.world_id";
  const timeline = detail ? "$3" : "child.timeline_id";
  const spaces = detail ? "AND r.space_id=ANY($4::text[])" : "";
  const featureSpaces = detail ? "AND space_id=ANY($4::text[])" : "";
  const excludeReruns = detail ? "AND (NOT $7 OR evidence->>'feature' <> 'rerun')" : "";
  // A Talk step surrounds the gateway call, including settlement. Match within that interval
  // before windowing: one run may have several steps, and model_calls counts route attempts.
  return `WITH settled AS (
       SELECT c.actor_id, c.evidence, c.recorded_at
       FROM clockgrove.model_calls c JOIN clockgrove.agent_runs r USING (tenant_id,world_id,run_id)
       WHERE c.tenant_id=$1 AND c.world_id=${world} AND r.timeline_id=${timeline} ${spaces}
         AND c.evidence IS NOT NULL
       UNION ALL
       SELECT actor_id,evidence,recorded_at FROM clockgrove.feature_model_calls
       WHERE tenant_id=$1 AND world_id=${world} AND timeline_id=${timeline} ${featureSpaces}
         ${excludeReruns}
     ), calls AS (
       SELECT actor_id, recorded_at, evidence->>'feature' AS feature,
         (evidence->>'costMicrousd')::numeric AS cost, tokens.*,
         coalesce((evidence->>'calls')::int,1) AS made
       FROM settled CROSS JOIN LATERAL (
         SELECT sum((a->>'inputTokens')::numeric) AS input,sum((a->>'outputTokens')::numeric) AS output,
           sum((a->>'cachedInputTokens')::numeric) AS cached,sum((a->>'cacheWriteInputTokens')::numeric) AS written,
           sum((a->>'reasoningTokens')::numeric) AS reasoning
         FROM jsonb_array_elements(evidence->'attempts') a
       ) tokens
       UNION ALL
       SELECT r.actor_id,s.ended_at,'talk',s.cost_microusd,s.input_tokens,s.output_tokens,
         s.cached_input_tokens,s.cache_write_input_tokens,s.reasoning_tokens,1
       FROM clockgrove.run_steps s JOIN clockgrove.agent_runs r USING (tenant_id,run_id)
       WHERE r.tenant_id=$1 AND r.world_id=${world} AND r.timeline_id=${timeline} ${spaces}
         AND s.kind='model_attempt' AND s.ended_at IS NOT NULL AND s.model_calls>0
         AND NOT EXISTS (
           SELECT 1 FROM clockgrove.model_calls c
           WHERE c.tenant_id=s.tenant_id AND c.run_id=s.run_id AND c.evidence IS NOT NULL
             AND c.recorded_at BETWEEN s.started_at AND s.ended_at
         )
     ), sources AS (
       SELECT false AS reported, * FROM calls
       UNION ALL
       SELECT true, NULL, r.recorded_at, item->>'feature',
         round((item->>'costUsd')::numeric * 1000000),
         (item->>'inputTokens')::numeric, (item->>'outputTokens')::numeric, NULL, NULL, NULL, 1
       FROM clockgrove.living_reports r CROSS JOIN LATERAL jsonb_array_elements(r.receipt->'modelCalls') item
       WHERE NOT r.duplicate AND r.tenant_id=$1 AND r.world_id=${world} AND r.timeline_id=${timeline} ${spaces}
     )`;
}
