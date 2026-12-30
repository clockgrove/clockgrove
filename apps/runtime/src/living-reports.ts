import { AuthorizationRefusedError } from "@clockgrove/application";
import { ContractDecodeError, decodeBrowserScope } from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { z } from "@clockgrove/model-gateway";
import { type PostgreSqlClient, withClientTransaction } from "@clockgrove/persistence";
import { worldAuthorization } from "./world-commands.js";

export const REPORT_ROUTE = "/v1/runtime/guests/model-reports";
const text = z
  .string()
  .min(1)
  .refine((value) => !value.includes("\0"));
const count = z.int().nonnegative();
const receipt = z.strictObject({
  tool: text,
  app: text,
  version: text,
  modelCalls: z.array(
    z.strictObject({
      feature: text,
      requestedModel: text,
      servedModel: text.nullable(),
      inputTokens: count,
      outputTokens: count,
      costUsd: z.number().nonnegative().nullable(),
      latencyMs: count,
      firstTextMs: count.nullable(),
    }),
  ),
});
const request = z.union([
  z.strictObject({
    scope: z.unknown(),
    operation: z.union([
      z.literal("not-understood"),
      z.string().regex(/^(play|shared)_[a-z0-9_]+$/u),
    ]),
    report: receipt.extend({ reportId: z.uuid(), words: text.optional() }),
  }),
  z.strictObject({
    scope: z.unknown(),
    operation: z.literal("append"),
    report: z.strictObject({
      reportId: z.uuid(),
      batchId: z.uuid(),
      modelCalls: receipt.shape.modelCalls.min(1),
    }),
  }),
]);
export function decodeLivingReport(body: unknown) {
  const result = request.safeParse(body);
  if (
    !result.success ||
    (result.data.operation === "not-understood" &&
      !("words" in result.data.report && result.data.report.words))
  )
    throw new ContractDecodeError("report", "invalid client report");
  return { ...result.data, scope: decodeBrowserScope(result.data.scope) };
}

export async function storeLivingReport(
  client: PostgreSqlClient,
  context: TrustedExecutionContext,
  input: ReturnType<typeof decodeLivingReport>,
) {
  if (context.callerKind !== "person" || !context.personaId || !context.worldMembershipId)
    throw new AuthorizationRefusedError("visitor required");
  const { tenantId, worldId, timelineId, spaceId } = input.scope;
  const { reportId } = input.report;
  const key = [tenantId, worldId, timelineId, spaceId, context.principalId, reportId];
  await withClientTransaction(client, { authorization: worldAuthorization(context) }, async () => {
    if ("batchId" in input.report) {
      const { batchId, modelCalls } = input.report;
      const result = await client.query(
        "SELECT clockgrove.append_living_calls($1,$2,$3,$4,$5,$6,$7) AS accepted",
        [
          worldId,
          timelineId,
          spaceId,
          context.personaId,
          reportId,
          batchId,
          JSON.stringify(modelCalls),
        ],
      );
      if (!result.rows[0]?.accepted) throw new AuthorizationRefusedError("client report required");
      return;
    }
    const { reportId: _id, words, ...data } = input.report;
    await client.query(
      `INSERT INTO clockgrove.living_reports
    (tenant_id,world_id,timeline_id,space_id,principal_id,report_id,persona_id,operation,receipt,has_words)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
      [...key, context.personaId, input.operation, JSON.stringify(data), words !== undefined],
    );
    // Reserve the text slot even for absent words so a retry cannot add them later.
    await client.query(
      `INSERT INTO clockgrove.living_report_words
    (tenant_id,world_id,timeline_id,space_id,principal_id,report_id,words)
    VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
      [...key, words ?? null],
    );
  });
}

/** The left join runs under the inspector's transaction and conversation ceiling. */
export async function reportedPage(
  client: PostgreSqlClient,
  input: import("./model-calls.js").ModelCallSearch,
) {
  const { scope, limit, clientReports, fromMs, toMs } = input;
  const result = await client.query(
    `
 SELECT r.position::text AS position, r.report_id AS "reportId", r.persona_id AS "personaId",
        r.operation,r.receipt, floor(extract(epoch FROM r.recorded_at)*1000)::bigint::text AS stamp,
        CASE WHEN r.has_words THEN coalesce(w.words,'redacted') END AS words
 FROM clockgrove.living_reports r LEFT JOIN clockgrove.living_report_words w
 USING (tenant_id,world_id,timeline_id,space_id,principal_id,report_id)
 WHERE r.tenant_id=$1 AND r.world_id=$2 AND r.timeline_id=$3 AND r.space_id=$4
 AND ($5::bigint IS NULL OR r.position < $5)
 AND ($6::double precision IS NULL OR r.recorded_at >= to_timestamp($6 / 1000))
 AND ($7::double precision IS NULL OR r.recorded_at < to_timestamp($7 / 1000))
 ORDER BY r.position DESC LIMIT $8`,
    [
      scope.tenantId,
      scope.worldId,
      scope.timelineId,
      scope.spaceId,
      clientReports?.before ?? null,
      fromMs ?? null,
      toMs ?? null,
      limit + 1,
    ],
  );
  const rows = result.rows as {
    position: string;
    reportId: string;
    personaId: string;
    operation: string;
    stamp: string;
    receipt: unknown;
    words: string | null;
  }[];
  return {
    reports: rows.slice(0, limit).map(({ receipt: data, stamp, position, ...entry }) => ({
      ...entry,
      ...(entry.operation === "carried-on"
        ? { reportedBy: "runtime" }
        : { ...receipt.parse(data), reportedBy: "client" }),
      recordedAtMs: Number(stamp),
    })),
    nextBefore: rows.length > limit ? rows[limit - 1]!.position : null,
  };
}
