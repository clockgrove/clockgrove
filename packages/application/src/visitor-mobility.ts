import {
  type AuthorityDecisionInputs,
  ContractDecodeError,
  decodeOpaqueId,
  type PrincipalId,
  type SpaceId,
  type WorldMembershipId,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import { createWorldState, type WorldState } from "@clockgrove/domain";
import {
  decideVisitorMobility,
  emptyVisitorSenses,
  type MobilityAction,
  type Possession,
  resolveVisitorTarget,
  type VisitorSenses,
  visitorInventory,
} from "@clockgrove/kernel";
import { computePayloadHash } from "./journal-verification.js";
import { PartitionStateIntegrityError } from "./partition-state.js";
import type { InstalledVisitorPolicy } from "./visitor-command.js";
import { publicVisitorInventory } from "./visitor-senses.js";

export interface VisitorHoldings {
  readonly senses?: VisitorSenses;
  readonly listeners?: readonly {
    readonly principalId: PrincipalId;
    readonly worldMembershipId: WorldMembershipId;
    readonly personaId: WorldPersonaId;
    readonly spaceId: SpaceId;
  }[];
  readonly possessions: readonly Possession[];
  readonly presentPersonas: readonly WorldPersonaId[];
  readonly presentRecipient?: {
    readonly recipientPersonaId: WorldPersonaId;
    readonly recipientPrincipalId: PrincipalId;
    readonly recipientWorldMembershipId: WorldMembershipId;
  };
}

type LocalAction = Exclude<MobilityAction, { kind: "crossSpace" }>;

function invalid(): never {
  throw new ContractDecodeError("command.payload", "expected a visitor mobility action");
}

export function decodeLocalAction(value: unknown): LocalAction {
  if (!value || typeof value !== "object" || !("kind" in value) || !("objectId" in value))
    return invalid();
  const objectId = decodeOpaqueId(value.objectId, "ObjectId");
  const { kind } = value;
  const length = Object.keys(value).length;
  if ((kind === "pickup" || kind === "drop") && length === 2) return { kind, objectId };
  if (
    (kind === "placeInContainer" || kind === "removeFromContainer") &&
    length === 3 &&
    "containerId" in value
  )
    return { kind, objectId, containerId: decodeOpaqueId(value.containerId, "ObjectId") };
  if (kind === "give" && length === 3 && "recipient" in value) {
    const r = value.recipient;
    if (r && typeof r === "object" && Object.keys(r).length === 2 && "kind" in r) {
      if (r.kind === "persona" && "personaId" in r)
        return {
          kind,
          objectId,
          recipient: { kind: r.kind, personaId: decodeOpaqueId(r.personaId, "WorldPersonaId") },
        };
      if (r.kind === "character" && "objectId" in r)
        return {
          kind,
          objectId,
          recipient: { kind: r.kind, objectId: decodeOpaqueId(r.objectId, "ObjectId") },
        };
    }
  }
  return invalid();
}

export function visitorPossession(event: {
  payload: unknown;
  payloadHash: string;
}): Possession | null {
  const { payload } = event;
  if (
    !payload ||
    typeof payload !== "object" ||
    !("action" in payload) ||
    !("personaId" in payload) ||
    computePayloadHash(payload) !== event.payloadHash
  )
    throw new PartitionStateIntegrityError("malformed-document");
  const action = decodeLocalAction(payload.action);
  if (action.kind === "drop" || action.kind === "placeInContainer") return null;
  const holder =
    action.kind === "give"
      ? action.recipient
      : {
          kind: "persona" as const,
          personaId: decodeOpaqueId(payload.personaId, "WorldPersonaId"),
        };
  return { objectId: action.objectId, holder };
}

export function movePossessions(
  installed: InstalledVisitorPolicy,
  state: WorldState,
  holdings: VisitorHoldings,
  inputs: AuthorityDecisionInputs,
  spaceId: SpaceId,
  action: LocalAction | SpaceId,
) {
  const definitions = installed.spaceDefinitions;
  const personaId = inputs.personaId!;
  if (!definitions) throw new TypeError("visitor mobility requires installed space definitions");
  const rooms = definitions.filter((room) => room.id === action);
  // Missing or ambiguous rooms must reach the kernel's hierarchy refusal, even without a frame.
  const resolved: MobilityAction =
    typeof action === "string"
      ? {
          kind: "crossSpace",
          spaceId: action,
          frameId: decodeOpaqueId(
            rooms.length === 1 ? rooms[0]!.frame.frameId : action,
            "SpatialFrameId",
          ),
        }
      : action;
  const senses = holdings.senses ?? emptyVisitorSenses;
  const visitor = {
    spaceId,
    personaId,
    roles: inputs.roles,
    presentPersonas: holdings.presentPersonas,
    senses,
  };
  const current = { state, possessions: holdings.possessions };
  let canonical = resolved;
  const protectedObjects = installed.policy.entities.some((item) => item.discoverBy || item.group);
  if (
    resolved.kind !== "crossSpace" &&
    (protectedObjects || installed.policy.entities.some((item) => item.light))
  ) {
    const resolve = (target: string) =>
      resolveVisitorTarget(installed.policy, current, visitor, target);
    const object = resolve(resolved.objectId);
    if (!object.ok) return object;
    const objectId = object.objectId;
    if ("containerId" in resolved) {
      const container = resolve(resolved.containerId);
      if (!container.ok) return container;
      canonical = { ...resolved, objectId, containerId: container.objectId };
    } else if (resolved.kind === "give" && resolved.recipient.kind === "character") {
      const recipient = resolve(resolved.recipient.objectId);
      if (!recipient.ok) return recipient;
      canonical = {
        ...resolved,
        objectId,
        recipient: { kind: "character", objectId: recipient.objectId },
      };
    } else canonical = { ...resolved, objectId };
  }
  const result = decideVisitorMobility(
    { ...installed.policy, spaceDefinitions: definitions },
    current,
    visitor,
    canonical,
  );
  const effects = { kind: resolved.kind, objectIds: result.objectIds, versions: result.versions };
  // Decisions are inspectable even on refusal, when there is no event to redact.
  const evidence = protectedObjects
    ? { kind: resolved.kind, objectIds: [], versions: [] }
    : effects;
  if (!result.ok) return { ...result, evidence };
  const next = createWorldState({ ...result.state, revision: state.revision + 1n });
  return {
    ok: true as const,
    evidence,
    next,
    inventory: publicVisitorInventory(
      installed.policy,
      next,
      { ...visitor, spaceId: canonical.kind === "crossSpace" ? canonical.spaceId : spaceId },
      visitorInventory(result.possessions, personaId),
    ),
    payload: {
      action: canonical,
      witnesses:
        resolved.kind === "crossSpace"
          ? []
          : state.entities
              .filter(
                (actor) =>
                  actor.spaceId === spaceId &&
                  (actor.needs || actor.conversationMode) &&
                  (!actor.lifecycle || actor.lifecycle.status === "active"),
              )
              .map((actor) => actor.objectId)
              .sort(),
      spaceId,
      personaId,
      revision: next.revision.toString(),
      simulationTime: next.simulationTime.toString(),
      ...(protectedObjects ? { protectedObjects: true } : {}),
      ...effects,
    },
  };
}

/** Apply only the recorded physical effects. Possessions fold separately by object and timeline. */
export function replayMobility(state: WorldState, payload: unknown): WorldState {
  const event = payload as Extract<ReturnType<typeof movePossessions>, { ok: true }>["payload"];
  if (
    event.revision !== (state.revision + 1n).toString() ||
    BigInt(event.simulationTime) < state.simulationTime
  )
    throw new PartitionStateIntegrityError("revision-mismatch");
  const { action } = event;
  const moved = new Set(event.objectIds);
  const entities = state.entities.map((entity) => {
    if (!moved.delete(entity.objectId)) return entity;
    if (action.kind === "crossSpace") {
      const frame = state.spatialFrames.find((item) => item.frameId === action.frameId);
      if (!frame) throw new PartitionStateIntegrityError("malformed-document");
      const { locationId: _location, movement: _movement, ...rest } = entity;
      return {
        ...rest,
        spaceId: action.spaceId,
        pose: { frameId: frame.frameId, frameVersion: frame.version, coordinates: frame.origin },
      };
    }
    if (entity.objectId !== action.objectId) return entity;
    const { containerId: _parent, ...base } = entity.containment!;
    return {
      ...entity,
      containment:
        action.kind === "placeInContainer" ? { ...base, containerId: action.containerId } : base,
    };
  });
  if (moved.size) throw new PartitionStateIntegrityError("malformed-document");
  return createWorldState({
    ...state,
    entities,
    revision: state.revision + 1n,
    simulationTime: BigInt(event.simulationTime) as WorldState["simulationTime"],
  });
}
