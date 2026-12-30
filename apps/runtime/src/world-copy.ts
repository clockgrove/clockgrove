import { decodeForkRequest } from "@clockgrove/application";
import { ContractDecodeError, decodeBrowserScope, decodeOpaqueId } from "@clockgrove/contracts";

export function historicalFork(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ContractDecodeError("fork", "expected a historical fork");
  const { version, forkRequestId, journalPosition, ...ids } = value as Record<string, unknown>;
  const scope = decodeBrowserScope(ids);
  const request = decodeForkRequest({
    version,
    forkRequestId,
    journalPosition,
    tenantId: scope.tenantId,
    worldId: scope.worldId,
    parentTimelineId: scope.timelineId,
  });
  return { scope, request };
}

export function closeCopyInput(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ContractDecodeError("copy", "expected a copy");
  const { version, branchTimelineId, ...ids } = value as Record<string, unknown>;
  if (version !== 1) throw new ContractDecodeError("version", "expected version 1");
  return {
    scope: decodeBrowserScope(ids),
    branchTimelineId: decodeOpaqueId(branchTimelineId, "TimelineId"),
  };
}
