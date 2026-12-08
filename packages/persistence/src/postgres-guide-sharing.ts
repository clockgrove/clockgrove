import {
  canonicalBytes,
  computePayloadHash,
  type RuntimeAuthorizationContext,
  type StoredCommandProposal,
} from "@clockgrove/application";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";
import { sha256Hex } from "./r2-bucket.js";

export interface GuideOperationRequest {
  readonly tenantId: string;
  readonly worldId: string;
  readonly timelineId: string;
  readonly spaceId: string;
  readonly actorId: string;
  readonly sessionId: string;
  readonly messageId: string;
  readonly proposal: StoredCommandProposal;
}

export interface GuideOperationOutcome {
  readonly status: "committed" | "refused";
  readonly code: string | null;
  readonly summary: string;
  readonly result: unknown;
}

export async function guideOperationBinding(request: GuideOperationRequest) {
  const { proposal } = request;
  const input = proposal.input as Readonly<Record<string, unknown>>;
  const commandId = `guide:${await sha256Hex(canonicalBytes([request.tenantId, request.sessionId, request.messageId, proposal]))}`;
  const payload = {
    ...(proposal.capability === "guide.share" ? { shareId: commandId } : {}),
    ...input,
    provenance: {
      ownerActorId: request.actorId,
      acquisition: "document-tool",
      epistemic: "direct",
      sources: [{ kind: "event", id: request.messageId, revision: 0 }],
      policyVersion: "guide-sharing-v1",
      modelVersion: "sealed-talk-proposal",
    },
  };
  return { commandId, payload, payloadHash: computePayloadHash(payload) };
}

/** The protected Talk operation owns sharing events; ordinary document reads remain private. */
export class PostgreSqlGuideSharing {
  constructor(private readonly client: PostgreSqlClient) {}

  async read(
    authorization: RuntimeAuthorizationContext,
    request: {
      readonly scope: {
        readonly tenantId: string;
        readonly worldId: string;
        readonly timelineId: string;
      };
      readonly actorId: string;
      readonly sessionId: string;
      readonly documentId: string;
      readonly version: number;
      readonly citationOrdinal?: number;
    },
  ): Promise<GuideOperationOutcome> {
    return withClientTransaction(this.client, { authorization }, async () => {
      const found = await this.client.query(
        `SELECT clockgrove.read_shared_field_guide($1,$2,$3,$4,$5,$6,$7,$8) AS result`,
        [
          request.scope.tenantId,
          request.scope.worldId,
          request.scope.timelineId,
          request.sessionId,
          request.actorId,
          request.documentId,
          request.version,
          request.citationOrdinal ?? null,
        ],
      );
      const result = (found.rows[0] as { readonly result: Record<string, unknown> }).result;
      const code = typeof result.refused === "string" ? result.refused : null;
      return {
        status: code === null ? "committed" : "refused",
        code,
        summary: "Field guide read",
        result,
      };
    });
  }

  async execute(
    authorization: RuntimeAuthorizationContext,
    request: GuideOperationRequest,
  ): Promise<GuideOperationOutcome> {
    const { proposal } = request;
    const { commandId, payload } = await guideOperationBinding(request);
    return withClientTransaction(this.client, { authorization }, async () => {
      const found = await this.client.query(
        `SELECT clockgrove.execute_field_guide_operation($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11::jsonb,$12) AS result`,
        [
          request.tenantId,
          request.worldId,
          request.timelineId,
          request.spaceId,
          request.actorId,
          request.sessionId,
          request.messageId,
          JSON.stringify(proposal),
          commandId,
          `${commandId}:authority`,
          JSON.stringify(payload),
          computePayloadHash(payload),
        ],
      );
      const result = (found.rows[0] as { readonly result: Record<string, unknown> }).result;
      const code = typeof result.refused === "string" ? result.refused : null;
      return {
        status: code === null ? "committed" : "refused",
        code,
        summary: code === null ? "Field guide operation committed" : `Refused: ${code}`,
        result,
      };
    });
  }
}
