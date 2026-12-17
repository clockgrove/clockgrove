import { ContractDecodeError, decodeOpaqueId, type SpaceId } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import type { decideVisitorUse } from "@clockgrove/kernel";
import {
  decideVisitorAction,
  replayVisitorTransition,
  type VisitorMap,
  type VisitorTransition,
} from "@clockgrove/kernel";
import { AuthorizationRefusedError } from "./authentication.js";
import { VISITOR_USE } from "./event-registry.js";
import { computePayloadHash } from "./journal-verification.js";
import { PartitionStateIntegrityError } from "./partition-state.js";
import { decodeLocalAction } from "./visitor-mobility.js";
import type { WorldCommandRequest } from "./world-command.js";

export interface InstalledVisitorPolicy {
  readonly contentHash: string;
  readonly policy: VisitorMap;
  readonly spaceDefinitions?: readonly {
    id: string;
    version: number;
    parent: { id: string; version: number } | null;
    frame: { frameId: string };
  }[];
}

export function isVisitorCommand(type: string) {
  return (
    type === VISITOR_USE ||
    type === "visitor.mobility" ||
    type === "visitor.join" ||
    type === "visitor.move"
  );
}

/** Only the authenticated persona may move. The journal also checks current membership under lock. */
export function visitorAction(
  request: WorldCommandRequest,
  installed?: InstalledVisitorPolicy,
): (anchor: SpaceId | null) => ReturnType<typeof decideVisitorAction> & {
  readonly objectUse?: Parameters<typeof decideVisitorUse>[3];
  readonly action?: ReturnType<typeof decodeLocalAction>;
} {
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
    if (
      command.type === VISITOR_USE &&
      Object.keys(payload).length === 4 &&
      "toolId" in payload &&
      "targetId" in payload &&
      "use" in payload &&
      typeof payload.use === "string"
    ) {
      const objectUse = {
        toolId: decodeOpaqueId(payload.toolId, "ObjectId"),
        targetId: decodeOpaqueId(payload.targetId, "ObjectId"),
        use: payload.use,
      };
      return (anchor) =>
        anchor === null
          ? { ok: false as const, code: "not-joined" as const, reason: "Join as a visitor first." }
          : { ok: true as const, spaceId: anchor, transition: null, objectUse };
    }
    if (
      command.type === "visitor.mobility" &&
      installed.spaceDefinitions &&
      "action" in payload &&
      Object.keys(payload).length === 2
    ) {
      const action = decodeLocalAction(payload.action);
      return (anchor: SpaceId | null) =>
        anchor === null
          ? { ok: false as const, code: "not-joined" as const, reason: "Join as a visitor first." }
          : { ok: true as const, spaceId: anchor, transition: null, action };
    }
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

type WitnessedVisit = VisitorTransition & {
  readonly arrivals: readonly string[];
  readonly departures: readonly string[];
};

export function witnessedVisit(transition: VisitorTransition, state: WorldState): WitnessedVisit {
  const arrivals: string[] = [];
  const departures: string[] = [];
  for (const actor of state.entities) {
    if (!actor.conversationMode || (actor.lifecycle && actor.lifecycle.status !== "active"))
      continue;
    if (actor.spaceId === transition.spaceId) arrivals.push(actor.objectId);
    if (transition.kind === "moved" && actor.spaceId === transition.fromSpaceId)
      departures.push(actor.objectId);
  }
  return { ...transition, arrivals: arrivals.sort(), departures: departures.sort() };
}

function witnessIds(value: unknown): string[] {
  if (!Array.isArray(value)) throw new PartitionStateIntegrityError("malformed-document");
  return value.map((id) => decodeOpaqueId(id, "ObjectId"));
}

export function decodeVisitorTransition(event: unknown): WitnessedVisit {
  if (typeof event !== "object" || !event || !("payload" in event) || !("payloadHash" in event))
    throw new PartitionStateIntegrityError("malformed-document");
  const { payload, payloadHash } = event;
  if (
    typeof payload !== "object" ||
    !payload ||
    !("kind" in payload) ||
    !("spaceId" in payload) ||
    !("arrivals" in payload) ||
    !("departures" in payload) ||
    computePayloadHash(payload) !== payloadHash
  )
    throw new PartitionStateIntegrityError("malformed-document");
  const spaceId = decodeOpaqueId(payload.spaceId, "SpaceId");
  const arrivals = witnessIds(payload.arrivals);
  const departures = witnessIds(payload.departures);
  if (payload.kind === "joined" && departures.length === 0)
    return { kind: "joined", spaceId, arrivals, departures };
  if (
    payload.kind === "moved" &&
    "exit" in payload &&
    typeof payload.exit === "string" &&
    "fromSpaceId" in payload
  )
    return {
      kind: "moved",
      arrivals,
      departures,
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
