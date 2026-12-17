import { ContractDecodeError, decodeOpaqueId, type SpaceId } from "@clockgrove/contracts";
import {
  decideVisitorAction,
  replayVisitorTransition,
  type VisitorMap,
  type VisitorTransition,
} from "@clockgrove/kernel";
import { AuthorizationRefusedError } from "./authentication.js";
import { computePayloadHash } from "./journal-verification.js";
import { PartitionStateIntegrityError } from "./partition-state.js";
import type { WorldCommandRequest } from "./world-command.js";

export interface InstalledVisitorPolicy {
  readonly contentHash: string;
  readonly policy: VisitorMap;
}

export function isVisitorCommand(type: string) {
  return type === "visitor.join" || type === "visitor.move";
}

/** Only the authenticated persona may move. The journal also checks current membership under lock. */
export function visitorAction(request: WorldCommandRequest, installed?: InstalledVisitorPolicy) {
  const {
    command,
    authorization,
    authorityDecision: { inputs },
  } = request;
  const { attribution, payload } = command;
  if (
    !installed ||
    request.clockCommand ||
    command.target.kind !== "world" ||
    command.target.id !== command.target.worldId ||
    authorization.callerKind !== "person" ||
    authorization.authentication?.method !== "issuer-token" ||
    inputs.callerKind !== "person" ||
    inputs.authentication?.method !== "issuer-token" ||
    inputs.principalId !== authorization.principalId ||
    attribution.principalId !== authorization.principalId ||
    !inputs.personaId ||
    inputs.personaId !== attribution.personaId ||
    attribution.effectiveActorId !== inputs.personaId ||
    !inputs.worldMembershipId ||
    inputs.worldMembershipId !== attribution.worldMembershipId ||
    !inputs.grants.some((grant) => grant === "runtime:world-command") ||
    !inputs.privacyCeiling.allowedCategories.some((category) => category === "public_scene") ||
    !authorization.privacyCeiling.allowedCategories.some((category) => category === "public_scene")
  )
    throw new AuthorizationRefusedError("You do not have permission to visit this world.");
  if (
    typeof payload === "object" &&
    payload !== null &&
    !Array.isArray(payload) &&
    "schemaVersion" in payload &&
    payload.schemaVersion === 1
  ) {
    if (command.type === "visitor.join" && Object.keys(payload).length === 1)
      return (anchor: SpaceId | null) =>
        decideVisitorAction(installed.policy, anchor, { kind: "join" });
    if (
      command.type === "visitor.move" &&
      Object.keys(payload).length === 2 &&
      "exit" in payload &&
      typeof payload.exit === "string"
    ) {
      const exit = payload.exit;
      return (anchor: SpaceId | null) =>
        decideVisitorAction(installed.policy, anchor, { kind: "move", exit });
    }
  }
  throw new ContractDecodeError("command.payload", "expected a visitor action");
}

export function decodeVisitorTransition(event: unknown): VisitorTransition {
  if (typeof event !== "object" || !event || !("payload" in event) || !("payloadHash" in event))
    throw new PartitionStateIntegrityError("malformed-document");
  const { payload, payloadHash } = event;
  if (
    typeof payload !== "object" ||
    !payload ||
    !("kind" in payload) ||
    !("spaceId" in payload) ||
    computePayloadHash(payload) !== payloadHash
  )
    throw new PartitionStateIntegrityError("malformed-document");
  const spaceId = decodeOpaqueId(payload.spaceId, "SpaceId");
  if (payload.kind === "joined") return { kind: "joined", spaceId };
  if (
    payload.kind === "moved" &&
    "exit" in payload &&
    typeof payload.exit === "string" &&
    "fromSpaceId" in payload
  )
    return {
      kind: "moved",
      spaceId,
      exit: payload.exit,
      fromSpaceId: decodeOpaqueId(payload.fromSpaceId, "SpaceId"),
    };
  throw new PartitionStateIntegrityError("malformed-document");
}

export function foldVisitorTransition(anchor: SpaceId | null, event: unknown): SpaceId {
  const next = replayVisitorTransition(anchor, decodeVisitorTransition(event));
  if (!next.ok) throw new PartitionStateIntegrityError("malformed-document");
  return next.spaceId;
}
