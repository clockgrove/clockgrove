import {
  type IngestionStore,
  type IngestionWorkflowEnvelope,
  ingestionRequestId,
  ingestionSourceSha256,
  ingestionStepFor,
} from "@clockgrove/application";
import type { IngestionRequestInput, IngestionState } from "@clockgrove/contracts";
import type { TrustedExecutionContext as TrustedContext } from "@clockgrove/contracts/trusted";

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
    // No ingestion row is written for a caller without the grant; the worker logs the refusal.
    deny: async () => undefined,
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
