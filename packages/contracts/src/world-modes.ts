import {
  type BrowserScope,
  decodeBrowserScope,
  decodeWorldModeState,
  type WorldMode,
} from "./browser-protocol.js";
import { type CommandId, decodeOpaqueId, type TimelineId } from "./ids.js";
import { ContractDecodeError, exactKeys, record } from "./validation.js";

// World modes: see docs/protocols/usage.md, "World modes". The mode itself is part of the world's
// status (`WorldModeState` in browser-protocol.ts), which every observer reads.

/** Sets the mode of the caller's space. */
export interface WorldModeRequest {
  readonly version: 1;
  readonly scope: BrowserScope;
  readonly mode: WorldMode;
  readonly reason: string | null;
}

export function decodeWorldModeRequest(value: unknown): WorldModeRequest {
  const path = "worldMode";
  const v = record(value, path);
  exactKeys(
    v,
    ["version", "tenantId", "worldId", "timelineId", "spaceId", "mode", "reason"],
    [],
    path,
  );
  if (v.version !== 1) throw new ContractDecodeError(`${path}.version`, "expected 1");
  const { tenantId, worldId, timelineId, spaceId } = v;
  const scope = decodeBrowserScope({ tenantId, worldId, timelineId, spaceId });
  return Object.freeze({
    version: 1,
    scope,
    ...decodeWorldModeState({ mode: v.mode, reason: v.reason }, path),
  });
}

/** Administrative command addressed through live. A null branch applies to all previews of the world. */
export interface PreviewActivityReceipt {
  readonly commandId: CommandId;
  readonly branchTimelineId: TimelineId | null;
  readonly stopped: boolean;
}
export interface PreviewActivityRequest extends PreviewActivityReceipt {
  readonly version: 1;
  readonly scope: BrowserScope;
}
export function decodePreviewActivityRequest(value: unknown): PreviewActivityRequest {
  const path = "previewActivity";
  const v = record(value, path);
  exactKeys(
    v,
    [
      "version",
      "tenantId",
      "worldId",
      "timelineId",
      "spaceId",
      "commandId",
      "branchTimelineId",
      "stopped",
    ],
    [],
    path,
  );
  if (v.version !== 1 || typeof v.stopped !== "boolean")
    throw new ContractDecodeError(path, "expected version 1 and a boolean stopped");
  const { tenantId, worldId, timelineId, spaceId } = v;
  return Object.freeze({
    version: 1,
    scope: decodeBrowserScope({ tenantId, worldId, timelineId, spaceId }),
    commandId: decodeOpaqueId(v.commandId, "CommandId", `${path}.commandId`),
    branchTimelineId:
      v.branchTimelineId === null
        ? null
        : decodeOpaqueId(v.branchTimelineId, "TimelineId", `${path}.branchTimelineId`),
    stopped: v.stopped,
  });
}
