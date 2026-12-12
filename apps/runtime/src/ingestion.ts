import {
  IngestionRequestRefusedError,
  type IngestionStore,
  type IngestionWorkflowEnvelope,
  ingestionRequestId,
  ingestionSourceSha256,
  ingestionStepFor,
  NO_PRIVACY_CEILING,
} from "@clockgrove/application";
import type {
  IngestionDeletionRequestInput,
  IngestionFailureReason,
  IngestionRejectionReason,
  IngestionRequestInput,
  IngestionState,
  IngestionStep,
  PrincipalId,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext as TrustedContext } from "@clockgrove/contracts/trusted";
import type { InspectorAccessReason, PostgreSqlInspectorAudit } from "@clockgrove/persistence";
import { validateIngestionAudio } from "./ingestion-audio.js";
import type { AuditedPort } from "./worker.js";

function refusedWith(
  withAudit: <T>(operation: (audit: PostgreSqlInspectorAudit) => Promise<T>) => Promise<T>,
) {
  return (
    scope: IngestionRequestInput["scope"],
    principalId: PrincipalId,
    reasonCode: InspectorAccessReason,
    correlationId?: import("@clockgrove/contracts").CorrelationId,
  ) =>
    withAudit((audit) =>
      audit.record(
        {
          tenantId: scope.tenantId,
          principalId,
          ...(correlationId === undefined ? {} : { correlationId }),
          privacyCeiling: NO_PRIVACY_CEILING,
        },
        {
          worldId: scope.worldId,
          timelineId: scope.timelineId,
          spaceId: scope.spaceId,
          decision: "deny",
          reasonCode,
          subject: "ingestion",
        },
      ),
    );
}

export interface IngestionAccepted {
  readonly requestId: string;
  readonly state: IngestionState;
  /** Present when the request ended `rejected`: the policy step's typed reason. */
  readonly rejectionReason?: IngestionRejectionReason;
  /** Present when the request ended `failed`: the step whose retries ran out. */
  readonly failedStep?: IngestionStep;
  /** Present when the request ended `failed` with a typed coverage or transcription reason. */
  readonly failureReason?: IngestionFailureReason;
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
  const audited = refusedWith(options.withAudit);
  const refused = (
    input: IngestionRequestInput,
    principalId: PrincipalId,
    reasonCode: InspectorAccessReason,
    correlationId?: import("@clockgrove/contracts").CorrelationId,
  ) => audited(input.scope, principalId, reasonCode, correlationId);
  return {
    inspect: async (input, context) => {
      await validateIngestionAudio(input.mediaType, input.source);
      let record: Awaited<ReturnType<IngestionStore["request"]>>;
      try {
        record = await options.withStore(async (store) =>
          store.request(
            {
              tenantId: context.tenantId,
              correlationId: context.correlationId,
              principalId: context.principalId,
              privacyCeiling: context.privacyCeiling,
              callerKind: context.callerKind,
              authentication: context.authentication,
            },
            await newRequest(input, context),
          ),
        );
      } catch (error) {
        // The insert policy's refusal is a 403 too, and audited as the authorizer's is.
        if (error instanceof IngestionRequestRefusedError)
          await refused(input, context.principalId, "runtime-grant-missing", context.correlationId);
        throw error;
      }
      // Available sources may still need extraction after an unavailable model route returns.
      if (
        record.created ||
        record.record.state === "available" ||
        ingestionStepFor(record.record.state, record.record.authorityMode) !== undefined
      ) {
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
      const { requestId, state, rejectionReason, failedStep, failureReason } = record.record;
      return {
        requestId,
        state,
        ...(rejectionReason === undefined ? {} : { rejectionReason }),
        ...(failedStep === undefined ? {} : { failedStep }),
        ...(failureReason === undefined ? {} : { failureReason }),
      };
    },
    // A caller refused the grant writes no ingestion row: the refusal is audited with subject
    // `ingestion`, as the inspector's routes audit theirs, under the requested tenant and scope.
    deny: (input, principalId: PrincipalId, denial, correlationId) =>
      refused(input, principalId, denial?.reasonCode ?? "authority-mismatch", correlationId),
  };
}

/**
 * The deletion route's port: records the requester's order, then starts (or restarts) the request's
 * Workflow, whose settle step moves it to `deleted` and tombstones its artifact. Refusals are audited
 * as the request route's are.
 */
export function ingestionDeletionPort(options: {
  readonly withStore: <T>(operation: (store: IngestionStore) => Promise<T>) => Promise<T>;
  readonly startWorkflow: (envelope: IngestionWorkflowEnvelope) => Promise<void>;
  readonly withAudit: <T>(operation: (audit: PostgreSqlInspectorAudit) => Promise<T>) => Promise<T>;
}): AuditedPort<IngestionDeletionRequestInput, IngestionAccepted> {
  const refused = refusedWith(options.withAudit);
  return {
    inspect: async (input, context) => {
      let record: Awaited<ReturnType<IngestionStore["requestDeletion"]>>;
      try {
        record = await options.withStore((store) =>
          store.requestDeletion(
            {
              tenantId: context.tenantId,
              correlationId: context.correlationId,
              principalId: context.principalId,
              privacyCeiling: context.privacyCeiling,
              callerKind: context.callerKind,
              authentication: context.authentication,
            },
            {
              ...input.scope,
              requestId: input.requestId,
              principalId: context.principalId,
              correlationId: context.correlationId,
              ...(context.worldMembershipId === undefined
                ? {}
                : { membershipId: context.worldMembershipId }),
              ...(context.personaId === undefined ? {} : { personaId: context.personaId }),
            },
          ),
        );
      } catch (error) {
        if (error instanceof IngestionRequestRefusedError)
          await refused(
            input.scope,
            context.principalId,
            "runtime-grant-missing",
            context.correlationId,
          );
        throw error;
      }
      await options.startWorkflow({
        version: 1,
        tenantId: record.tenantId,
        worldId: record.worldId,
        timelineId: record.timelineId,
        spaceId: record.spaceId,
        requestId: record.requestId,
        privacyClass: record.privacyClass,
      });
      return { requestId: record.requestId, state: record.state };
    },
    deny: (input, principalId: PrincipalId, denial, correlationId) =>
      refused(input.scope, principalId, denial?.reasonCode ?? "authority-mismatch", correlationId),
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
    targetWorld: input.targetWorld ?? false,
    clientRequestKey: input.clientRequestKey,
  });
  return {
    requestId,
    ...input.scope,
    targetSpaceIds: input.targetSpaceIds,
    targetWorld: input.targetWorld ?? false,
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
