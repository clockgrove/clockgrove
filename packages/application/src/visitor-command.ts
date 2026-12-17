import { ContractDecodeError, type SpaceId } from "@clockgrove/contracts";
import { decideVisitorAction, type VisitorMap } from "@clockgrove/kernel";
import { AuthorizationRefusedError } from "./authentication.js";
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
    route,
  } = request;
  const { attribution, payload } = command;
  if (
    !installed ||
    installed.policy.entrySpaceId !== route.spaceId ||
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
