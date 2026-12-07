import type { RuntimeAuthorizationContext, WorldGraphScope } from "@clockgrove/application";
import type { GraphExtractionProposal } from "@clockgrove/contracts";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

export interface GraphProposalScope extends WorldGraphScope {
  readonly spaceId: string;
  readonly sourceId: string;
  readonly accessClass: string;
}

/** The extraction workflow calls this within its journal-output transaction. */
export async function writeGraphProposalsInTransaction(
  client: PostgreSqlClient,
  scope: GraphProposalScope,
  proposals: readonly GraphExtractionProposal[],
): Promise<void> {
  for (const p of proposals) {
    const result = await client.query(
      `INSERT INTO clockgrove.graph_proposals
        (tenant_id, world_id, timeline_id, space_id, source_id, proposal_id, source_hash,
         extractor, extractor_version, page, byte_start, byte_end, confidence, content,
         access_class, principal_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16)
       ON CONFLICT DO NOTHING RETURNING proposal_id`,
      [
        scope.tenantId,
        scope.worldId,
        scope.timelineId,
        scope.spaceId,
        scope.sourceId,
        p.proposalId,
        p.sourceHash,
        p.extractor,
        p.extractorVersion,
        p.span.page ?? null,
        p.span.byteStart,
        p.span.byteEnd,
        p.confidence,
        JSON.stringify(p.content),
        scope.accessClass,
        `system:world:${scope.worldId}`,
      ],
    );
    if (result.rows.length === 0) {
      const existing = await client.query(
        `SELECT source_hash, extractor, extractor_version, page, byte_start, byte_end,
           confidence, content = $6::jsonb AS content_matches, access_class, space_id FROM clockgrove.graph_proposals
         WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND source_id=$4 AND proposal_id=$5`,
        [
          scope.tenantId,
          scope.worldId,
          scope.timelineId,
          scope.sourceId,
          p.proposalId,
          JSON.stringify(p.content),
        ],
      );
      const row = existing.rows[0] as Record<string, unknown> | undefined;
      if (
        !row ||
        row.source_hash !== p.sourceHash ||
        row.extractor !== p.extractor ||
        row.extractor_version !== p.extractorVersion ||
        row.page !== (p.span.page ?? null) ||
        row.byte_start !== p.span.byteStart ||
        row.byte_end !== p.span.byteEnd ||
        row.confidence !== p.confidence ||
        row.access_class !== scope.accessClass ||
        row.space_id !== scope.spaceId ||
        row.content_matches !== true
      ) {
        throw new Error("conflicting graph proposal replay");
      }
    }
  }
}

export async function decideGraphProposal(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: GraphProposalScope,
  proposalId: string,
  decision: "accept" | "reject",
): Promise<"accept" | "reject"> {
  return withClientTransaction(client, { authorization }, async () => {
    const result = await client.query(
      "SELECT clockgrove.decide_graph_proposal($1,$2,$3,$4,$5,$6) AS decision",
      [scope.tenantId, scope.worldId, scope.timelineId, scope.sourceId, proposalId, decision],
    );
    return (result.rows[0] as { decision: "accept" | "reject" }).decision;
  });
}

export async function acceptGraphClaimInTransaction(
  client: PostgreSqlClient,
  scope: GraphProposalScope,
  proposalId: string,
  eventId: string,
  contradictedEvidenceEventId?: string,
): Promise<string> {
  const result = await client.query(
    "SELECT clockgrove.accept_graph_claim($1,$2,$3,$4,$5,$6,$7) AS claim_id",
    [
      scope.tenantId,
      scope.worldId,
      scope.timelineId,
      scope.sourceId,
      proposalId,
      eventId,
      contradictedEvidenceEventId ?? null,
    ],
  );
  return (result.rows[0] as { claim_id: string }).claim_id;
}

/** Journal output and derived claims commit together; replay never needs a model. */
export async function commitGraphExtraction(
  client: PostgreSqlClient,
  scope: import("@clockgrove/application").GraphExtractionScope,
  record: import("@clockgrove/application").GraphExtractionRecord,
  policy: import("@clockgrove/application").GraphExtractionPolicy,
): Promise<void> {
  const { graphExtractionJournalRequest, graphProposalMeetsPolicy } = await import(
    "@clockgrove/application"
  );
  const { executeJournalStatement } = await import("./postgres-journal.js");
  const request = await graphExtractionJournalRequest(scope, record);
  await withClientTransaction(client, { authorization: scope.authorization }, async () => {
    await executeJournalStatement(client, request);
    const proposalScope = { ...scope, accessClass: scope.privacyClass };
    await writeGraphProposalsInTransaction(client, proposalScope, record.proposals);
    for (const proposal of record.proposals) {
      if (proposal.content.kind === "claim" && graphProposalMeetsPolicy(proposal, policy)) {
        await acceptGraphClaimInTransaction(
          client,
          proposalScope,
          proposal.proposalId,
          request.events[0]!.eventId,
          record.contradictions?.find((item) => item.proposalId === proposal.proposalId)
            ?.evidenceEventId,
        );
      }
    }
  });
}
