import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";

/** The Caller fields of a test context that stands for an authenticated player. */
export const testPlayerCaller = {
  callerKind: "person",
  facts: {},
  authentication: {
    method: "issuer-token",
    issuer: "https://issuer.test",
    authenticatedAt: 0,
    expiresAt: 4_102_444_800_000,
  },
} as const;

export function trustedTestContext() {
  return constructTrustedExecutionContext({
    version: 1,
    tenantId: "tenant-runtime",
    principalId: "principal-runtime",
    worldId: "world-runtime",
    timelineId: "timeline-runtime",
    spaceId: "space-runtime",
    roles: [],
    grants: [],
    privacyCeiling: { version: 1, allowedCategories: ["operator_evidence"] },
    correlationId: "correlation-runtime",
    requestId: "request-runtime",
    codeVersion: "test",
    protocolVersion: 1,
    ...testPlayerCaller,
  });
}
