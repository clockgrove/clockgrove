import {
  type IngestionStore,
  type IngestionWorkflowEnvelope,
  ingestionRequestId,
  ingestionSourceSha256,
  ingestionStepFor,
  NO_PRIVACY_CEILING,
} from "@clockgrove/application";
import type { IngestionRequestInput, IngestionState, PrincipalId } from "@clockgrove/contracts";
import type { TrustedExecutionContext as TrustedContext } from "@clockgrove/contracts/trusted";
import type { PostgreSqlInspectorAudit } from "@clockgrove/persistence";

import type { AuditedPort } from "./worker.js";

export interface IngestionAccepted {
  readonly requestId: string;
  readonly state: IngestionState;
}

/**
 * The ingestion route's port. `withStore` runs one operation over one connection's store;
 * `startWorkflow` must be idempotent for an envelope's instance ID.
 */
export function ingestionPort(options: {
  readonly withStore: <T>(operation: (store: IngestionStore) => Promise<T>) => Promise<T>;
  readonly startWorkflow: (envelope: IngestionWorkflowEnvelope) => Promise<void>;
  /** The inspector audit over one connection, where a refused caller is recorded. */
  readonly withAudit: <T>(operation: (audit: PostgreSqlInspectorAudit) => Promise<T>) => Promise<T>;
}): AuditedPort<IngestionRequestInput, IngestionAccepted> {
  return {
    inspect: async (input, context) => {
      const record = await options.withStore(async (store) =>
        store.request(
          {
            tenantId: context.tenantId,
            principalId: context.principalId,
            privacyCeiling: context.privacyCeiling,
          },
          await newRequest(input, context),
        ),
      );
      // A repeat of a request whose run stopped short starts it again; the run resumes from its row.
      if (record.created || ingestionStepFor(record.record.state) !== undefined) {
        await options.startWorkflow({
          version: 1,
          tenantId: record.record.tenantId,
          worldId: record.record.worldId,
          timelineId: record.record.timelineId,
          spaceId: record.record.spaceId,
          requestId: record.record.requestId,
          privacyClass: record.record.privacyClass,
        });
      }
      return { requestId: record.record.requestId, state: record.record.state };
    },
    // A caller refused the grant writes no ingestion row: the refusal is audited with subject
    // `ingestion`, as the inspector's routes audit theirs, under the requested tenant and scope.
    deny: (input, principalId: PrincipalId, denial) =>
      options.withAudit((audit) =>
        audit.record(
          { tenantId: input.scope.tenantId, principalId, privacyCeiling: NO_PRIVACY_CEILING },
          {
            worldId: input.scope.worldId,
            timelineId: input.scope.timelineId,
            spaceId: input.scope.spaceId,
            decision: "deny",
            reasonCode: denial?.reasonCode ?? "authority-mismatch",
            subject: "ingestion",
          },
        ),
      ),
  };
}

async function newRequest(input: IngestionRequestInput, context: TrustedContext) {
  const sourceSha256 = await ingestionSourceSha256(input.source);
  const requestId = await ingestionRequestId({
    principalId: context.principalId,
    worldId: input.scope.worldId,
    sourceSha256Hex: sourceSha256,
    timelineId: input.scope.timelineId,
    spaceId: input.scope.spaceId,
    targetSpaceIds: input.targetSpaceIds,
    clientRequestKey: input.clientRequestKey,
  });
  return {
    requestId,
    ...input.scope,
    targetSpaceIds: input.targetSpaceIds,
    principalId: context.principalId,
    sourceSha256,
    mediaType: input.mediaType,
    byteLength: input.source.byteLength,
    privacyClass: input.privacyClass,
    authorityMode: input.authorityMode,
    retention: input.retention,
    refresh: input.refresh,
    clientRequestKey: input.clientRequestKey,
    source: input.source,
    correlationId: context.correlationId,
    ...(context.worldMembershipId === undefined ? {} : { membershipId: context.worldMembershipId }),
    ...(context.personaId === undefined ? {} : { personaId: context.personaId }),
  };
}
