import { AuthorizationRefusedError, refusalRule } from "@clockgrove/application";
import { ContractDecodeError, decodeBrowserScope } from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { gameEndingFor, gameFactOf } from "@clockgrove/domain";
import { z } from "@clockgrove/model-gateway";
import {
  type PostgreSqlClient,
  reportedWaitFacts,
  withClientTransaction,
} from "@clockgrove/persistence";
import { observeReportedCalls } from "./engine-telemetry.js";
import { worldAuthorization } from "./world-commands.js";

export const REPORT_ROUTE = "/v1/runtime/guests/model-reports";
const text = z
  .string()
  .min(1)
  .refine((value) => !value.includes("\0"));
const count = z.int().nonnegative();
const receipt = z.strictObject({
  elapsedMs: count.optional(),
  answerBytes: count.optional(),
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
      failed: z.boolean().optional(),
      firstTextMs: count.nullable(),
      input: z
        .strictObject({ privacyClass: z.enum(["conversation", "private_cognition"]), text })
        .optional(),
    }),
  ),
});
const action = {
  act: text.optional(),
  commandId: text.optional(),
  status: text.optional(),
  code: text.optional(),
};
const stored = receipt.extend({
  ...action,
  wordLength: count.optional(),
  wordsWithheldReason: z.literal("too_long").optional(),
});
const request = z.union([
  z.strictObject({
    scope: z.unknown(),
    ...action,
    operation: z.union([z.literal("not-understood"), z.string().regex(/^play_[a-z0-9_]+$/u)]),
    report: receipt.extend({ reportId: z.uuid(), words: text.optional() }),
  }),
  z.strictObject({
    scope: z.unknown(),
    operation: z.literal("append"),
    report: z
      .strictObject({
        reportId: z.uuid(),
        batchId: z.uuid(),
        elapsedMs: receipt.shape.elapsedMs,
        answerBytes: receipt.shape.answerBytes,
        modelCalls: receipt.shape.modelCalls,
      })
      .refine(
        (batch) =>
          batch.modelCalls.length > 0 ||
          batch.elapsedMs !== undefined ||
          batch.answerBytes !== undefined,
      ),
  }),
]);
export function decodeLivingReport(body: unknown, omitWords = false) {
  const result = request.safeParse(body);
  if (
    !result.success ||
    (result.data.operation === "not-understood" &&
      !("words" in result.data.report && result.data.report.words))
  )
    throw new ContractDecodeError("report", "invalid client report");
  const { report } = result.data;
  const omittedLength = omitWords && "words" in report ? report.words?.length : undefined;
  if (omittedLength !== undefined && "words" in report) delete report.words;
  return { ...result.data, scope: decodeBrowserScope(result.data.scope), omittedLength };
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
  const inputs: Record<number, string> = {};
  const calls = input.report.modelCalls.map((call, index) => {
    if (!call.input) return call;
    inputs[index] = call.input.text;
    return { ...call, input: { privacyClass: call.input.privacyClass, text: "redacted" } };
  });
  const added = await withClientTransaction(
    client,
    { authorization: worldAuthorization(context) },
    async () => {
      if ("batchId" in input.report) {
        const { batchId, elapsedMs, answerBytes } = input.report;
        const result = await client.query(
          "SELECT clockgrove.append_living_calls($1,$2,$3,$4,$5,$6,$7,$8,$9) AS added",
          [
            worldId,
            timelineId,
            spaceId,
            context.personaId,
            reportId,
            batchId,
            JSON.stringify(calls),
            JSON.stringify(inputs),
            JSON.stringify({ elapsedMs, answerBytes }),
          ],
        );
        const { added } = result.rows[0] as { added: boolean | null };
        if (added === null) throw new AuthorizationRefusedError("client report required");
        return added;
      }
      const { reportId: _id, words, ...data } = input.report;
      const { scope: _scope, operation, report: _report, omittedLength, ...act } = input;
      const inserted = await client.query(
        `INSERT INTO clockgrove.living_reports
    (tenant_id,world_id,timeline_id,space_id,principal_id,report_id,persona_id,operation,receipt,has_words)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING RETURNING 1`,
        [
          ...key,
          context.personaId,
          operation,
          JSON.stringify({
            ...data,
            ...act,
            wordLength: words?.length ?? omittedLength,
            ...(omittedLength !== undefined && { wordsWithheldReason: "too_long" }),
            modelCalls: calls,
          }),
          words !== undefined || omittedLength !== undefined,
        ],
      );
      if (!inserted.rows.length) {
        if (
          "act" in act &&
          act.act === "leave" &&
          act.commandId &&
          act.status &&
          act.status !== "departing"
        )
          await client.query("SELECT clockgrove.finish_living_leave($1,$2,$3,$4,$5,$6,$7)", [
            worldId,
            timelineId,
            spaceId,
            context.personaId,
            act.commandId,
            act.status,
            act.code ?? null,
          ]);
        return false;
      }
      // Reserve the text slot even for absent words so a retry cannot add them later.
      await client.query(
        `INSERT INTO clockgrove.living_report_words
    (tenant_id,world_id,timeline_id,space_id,principal_id,report_id,words,inputs)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [...key, words ?? null, JSON.stringify(inputs)],
      );
      return true;
    },
  );
  if (added && calls.length) observeReportedCalls(worldId, calls);
}

/** The left join runs under the inspector's transaction and conversation ceiling. */
export async function reportedPage(
  client: PostgreSqlClient,
  input: import("./model-calls.js").ModelCallSearch,
  context: TrustedExecutionContext,
) {
  const roles = context.roles.map(String);
  const allowed = context.privacyCeiling.allowedCategories;
  const restriction =
    !roles.includes("owner") || roles.includes("actor")
      ? "owner_required"
      : !allowed.includes("conversation")
        ? "conversation_required"
        : undefined;
  const { scope, limit, clientReports, fromMs, toMs } = input;
  const result = await client.query(
    `
 SELECT r.position::text AS position, r.report_id AS "reportId", r.persona_id AS "personaId",
        r.operation,r.receipt, floor(extract(epoch FROM r.recorded_at)*1000)::bigint::text AS stamp,
        r.has_words AS "hasWords", w.words, w.inputs,
        c.status AS "commandStatus", c.command_id AS "linkedId", c.result#>>'{projectionDelta,refusal,rule}' AS rule,
        coalesce(c.result#>>'{projectionDelta,refusal,code}', c.result#>>'{value,refusal,code}',
          journal.refusal) AS refusal,
        c.result#>'{value,endings}' @> '[{"result":"win"}]'::jsonb AS won,
        journal.points, journal.position AS "journalPosition"
 FROM clockgrove.living_reports r LEFT JOIN clockgrove.living_report_words w
 ON $9 AND (w.tenant_id,w.world_id,w.timeline_id,w.space_id,w.principal_id,w.report_id)
 = (r.tenant_id,r.world_id,r.timeline_id,r.space_id,r.principal_id,r.report_id)
 LEFT JOIN clockgrove.command_receipts c ON c.tenant_id=r.tenant_id
 AND c.command_id=r.receipt->>'commandId' AND c.target_address->>'worldId'=r.world_id
 AND c.target_address->>'timelineId'=r.timeline_id AND c.routed_space_id=r.space_id
 AND c.attribution->>'principalId'=r.principal_id AND c.attribution->>'personaId'=r.persona_id
 LEFT JOIN LATERAL (
   SELECT min(e.journal_position)::text AS position,
     max(e.payload#>>'{outcome,code}') FILTER (WHERE e.event_type='visitor.referee') AS refusal,
     jsonb_agg(jsonb_build_object('gameId',e.payload#>'{fact,gameId}','id',e.payload#>'{fact,points}',
       'worth',e.payload#>'{fact,worth}') ORDER BY e.journal_position)
       FILTER (WHERE e.event_type='visitor.commons' AND e.payload#>>'{fact,action}'='game-points'
         AND e.payload#>>'{fact,principalId}'=r.principal_id AND e.payload#>>'{fact,personaId}'=r.persona_id
         AND e.payload#>>'{fact,worldMembershipId}'=c.attribution->>'worldMembershipId') AS points
   FROM clockgrove.journal_events e
   WHERE e.tenant_id=r.tenant_id AND e.world_id=r.world_id AND e.timeline_id=r.timeline_id
     AND e.command_id=c.command_id AND e.space_id=r.space_id
 ) journal ON true
 WHERE NOT r.duplicate AND r.tenant_id=$1 AND r.world_id=$2 AND r.timeline_id=$3 AND r.space_id=$4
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
      restriction === undefined,
    ],
  );
  const rows = result.rows as {
    position: string;
    reportId: string;
    personaId: string;
    operation: string;
    stamp: string;
    receipt: unknown;
    hasWords: boolean;
    words: string | null;
    inputs: Record<number, string> | null;
    commandStatus: string | null;
    linkedId: string | null;
    rule: string | null;
    refusal: string | null;
    won: boolean | null;
    points: { gameId: string; id: string; worth: number }[] | null;
    journalPosition: string | null;
  }[];
  type Earnings = {
    points: NonNullable<(typeof rows)[number]["points"]>;
    endings: NonNullable<ReturnType<typeof gameEndingFor>>[];
  };
  const waits = new Map<string, Earnings>();
  const page = rows.slice(0, limit);
  const ids = page.flatMap((row) =>
    row.linkedId && row.commandStatus === "committed" ? [row.linkedId] : [],
  );
  for (const event of await reportedWaitFacts(client, scope, ids)) {
    const fact = gameFactOf(event.fact);
    if (!fact) continue;
    const earned: Earnings = waits.get(event.commandId) ?? { points: [], endings: [] };
    if (fact.action === "game-points" && fact.credit)
      earned.points.push({ gameId: fact.gameId, id: fact.points, worth: fact.worth });
    const ending = gameEndingFor(fact, event.player);
    if (ending) earned.endings.push(ending);
    waits.set(event.commandId, earned);
  }
  return {
    reports: page.map(
      ({
        receipt: data,
        stamp,
        position,
        inputs,
        hasWords,
        words,
        linkedId,
        commandStatus,
        rule,
        refusal,
        won: directWin,
        points,
        journalPosition,
        ...entry
      }) => {
        const base = {
          ...entry,
          recordedAtMs: Number(stamp),
          words: hasWords ? (words ?? "redacted") : null,
          ...(hasWords && words === null && { wordsWithheldReason: restriction ?? "erased" }),
        };
        if (entry.operation === "carried-on") return { ...base, reportedBy: "runtime" };
        const {
          commandId: _id,
          status: recorded,
          code,
          modelCalls,
          ...report
        } = stored.parse(data);
        const earned = linkedId ? waits.get(linkedId) : undefined;
        const won = directWin || earned?.endings.some((ending) => ending.result === "win");
        const status =
          recorded === "departing"
            ? (commandStatus ?? "pending")
            : recorded === "waiting" && commandStatus && commandStatus !== "pending"
              ? commandStatus
              : recorded;
        const refused =
          refusal || status === "rejected" || status === "failed" || status === "refused";
        const reason = refusal ?? code;
        return {
          ...base,
          ...report,
          reportedBy: "client",
          ...(report.act && {
            commandId: linkedId,
            journalPosition,
            points: [...(points ?? []), ...(earned?.points ?? [])],
            ...(earned?.endings.length && { endings: earned.endings }),
            outcome: refused ? "refused" : won ? "won" : status === "committed" ? "done" : status,
            code: reason ?? null,
            rule: rule ?? (refused && reason ? (refusalRule(reason) ?? null) : won ? "win" : null),
          }),
          modelCalls: modelCalls.map((call, index) => {
            if (!call.input) return call;
            const visible =
              call.input.privacyClass === "conversation" || allowed.includes("private_cognition");
            const text = visible ? inputs?.[index] : undefined;
            return {
              ...call,
              input: {
                ...call.input,
                text: text ?? "redacted",
                ...(text === undefined && {
                  withheldReason:
                    restriction ?? (visible ? "erased" : "private_cognition_required"),
                }),
              },
            };
          }),
        };
      },
    ),
    nextBefore: rows.length > limit ? rows[limit - 1]!.position : null,
  };
}
