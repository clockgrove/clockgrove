import { AuthorizationRefusedError } from "@clockgrove/application";
import { ContractDecodeError, decodeBrowserScope } from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { z } from "@clockgrove/model-gateway";
import { type PostgreSqlClient, withClientTransaction } from "@clockgrove/persistence";
import { isWorldGuest, worldAuthorization } from "./world-commands.js";

export const REPORT_ROUTE = "/v1/runtime/guests/model-reports";
const text = z.string().min(1).refine(value=>!value.includes("\0"));
const count = z.int().nonnegative();
const receipt = z.strictObject({
  tool:text, app:text, version:text,
  modelCalls:z.array(z.strictObject({
    feature:text, requestedModel:text, servedModel:text.nullable(),
    inputTokens:count, outputTokens:count, costUsd:z.number().nonnegative().nullable(),
    latencyMs:count, firstTextMs:count.nullable(),
  })),
});
const request = z.strictObject({
  scope:z.unknown(),
  operation:z.enum(["play_act","play_look","not-understood"]),
  report:receipt.extend({reportId:z.uuid(),words:text.optional()}),
});
export function decodeLivingReport(body:unknown) {
  const result=request.safeParse(body);
  if (!result.success || (result.data.operation==="not-understood" && !result.data.report.words))
    throw new ContractDecodeError("report","invalid client report");
  return {...result.data,scope:decodeBrowserScope(result.data.scope)};
}

export async function storeLivingReport(client:PostgreSqlClient, context:TrustedExecutionContext, input:ReturnType<typeof decodeLivingReport>){
  if (!isWorldGuest(context) || !context.personaId || !context.worldMembershipId)
    throw new AuthorizationRefusedError("guest required");
  const {tenantId,worldId,timelineId,spaceId}=input.scope;
  const {reportId,words,...data}=input.report;
  const key=[tenantId,worldId,timelineId,spaceId,context.principalId,reportId];
  await withClientTransaction(client,{authorization:worldAuthorization(context)},async()=>{
    await client.query(`INSERT INTO clockgrove.living_reports
    (tenant_id,world_id,timeline_id,space_id,principal_id,report_id,persona_id,operation,receipt,has_words)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
    [...key,context.personaId,input.operation,JSON.stringify(data),words!==undefined]);
    // Reserve the text slot even for absent words so a retry cannot add them later.
    await client.query(`INSERT INTO clockgrove.living_report_words
    (tenant_id,world_id,timeline_id,space_id,principal_id,report_id,words)
    VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,[...key,words??null]);
  });
}
