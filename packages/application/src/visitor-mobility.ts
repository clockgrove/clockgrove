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
  bodyOf,
  carriedLoad,
  decideVisitorMobility,
  type decideVisitorUse,
  hidesVisitorItems,
  type MobilityAction,
  type MobilityState,
  type Possession,
  resolveVisitorTarget,
  VISITOR_BODY_KIND,
  type VisitorMap,
  type VisitorObserver,
  visitorDark,
  visitorInventory,
  visitorItem,
  visitorItemById,
} from "@clockgrove/kernel";
import { computePayloadHash } from "./journal-verification.js";
import { PartitionStateIntegrityError } from "./partition-state.js";
import type { InstalledVisitorPolicy } from "./visitor-command.js";

export interface VisitorHoldings {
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
  // A brought thing's first holder is its bringer; nothing else of its event says who holds it.
  if (
    payload &&
    typeof payload === "object" &&
    "mediaId" in payload &&
    "objectId" in payload &&
    "personaId" in payload &&
    !("action" in payload)
  ) {
    if (computePayloadHash(payload) !== event.payloadHash)
      throw new PartitionStateIntegrityError("malformed-document");
    return {
      objectId: decodeOpaqueId(payload.objectId, "ObjectId"),
      holder: { kind: "persona", personaId: decodeOpaqueId(payload.personaId, "WorldPersonaId") },
    };
  }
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

type ObjectUse = Parameters<typeof decideVisitorUse>[3];

/** Resolve both public operands before ownership checks, giving a lit group precedence. */
export function resolveVisitorOperands(
  policy: VisitorMap,
  current: MobilityState,
  visitor: VisitorObserver & { spaceId: SpaceId },
  input: LocalAction | ObjectUse,
) {
  if (!hidesVisitorItems(policy)) return { ok: true, input } as const;
  const first = resolveVisitorTarget(
    policy,
    current,
    visitor,
    "toolId" in input ? input.toolId : input.objectId,
  );
  const other =
    "targetId" in input
      ? input.targetId
      : "containerId" in input
        ? input.containerId
        : input.kind === "give" && input.recipient.kind === "character"
          ? input.recipient.objectId
          : undefined;
  const second =
    other === undefined ? undefined : resolveVisitorTarget(policy, current, visitor, other);
  if (second && !second.ok && second.code === "group") return second;
  if (!first.ok) return first;
  if (second && !second.ok) return second;
  const objectId = first.objectId;
  const resolved: LocalAction | ObjectUse =
    "toolId" in input
      ? { ...input, toolId: objectId, targetId: second!.objectId }
      : "containerId" in input
        ? { ...input, objectId, containerId: second!.objectId }
        : input.kind === "give" && input.recipient.kind === "character"
          ? { ...input, objectId, recipient: { kind: "character", objectId: second!.objectId } }
          : { ...input, objectId };
  return { ok: true, input: resolved } as const;
}

/** Use the same public handles and lit groups for look and the committed mobility receipt. */
export function publicVisitorInventory(
  policy: VisitorMap,
  current: MobilityState,
  spaceId: SpaceId,
  visitor: VisitorObserver,
) {
  const held = visitorInventory(current.possessions, visitor.personaId);
  if (!held.length || !hidesVisitorItems(policy)) return held;
  const lit = !visitorDark(policy, spaceId, current.state, visitor.senses);
  const inventory = new Set(
    held.flatMap((id) => {
      const item = visitorItemById(policy, id);
      if (!item?.discoverBy && !item?.group) return [id];
      const view = visitorItem(policy, visitor, item, lit);
      return view ? [view.id] : [];
    }),
  );
  return [...inventory];
}

export function movePossessions(
  installed: InstalledVisitorPolicy,
  state: WorldState,
  holdings: VisitorHoldings,
  inputs: AuthorityDecisionInputs,
  spaceId: SpaceId,
  action: LocalAction | SpaceId,
  senses: VisitorObserver["senses"],
  /** The exit a crossing takes, whose way a carrying world reads. */
  exit?: string,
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
          ...(exit !== undefined && { exit }),
        }
      : action;
  const policy = {
    ...installed.policy,
    ...(installed.facts && { facts: installed.facts }),
    spaceDefinitions: definitions,
  };
  // A heavily laden crossing is loud: its transition says so to those who witness it.
  const laden =
    resolved.kind === "crossSpace" &&
    policy.carrying === true &&
    carriedLoad(
      policy,
      state,
      bodyOf(policy, VISITOR_BODY_KIND),
      visitorInventory(holdings.possessions, personaId),
    ).band !== "easy";
  const result = decideVisitorMobility(
    policy,
    { state, possessions: holdings.possessions },
    { spaceId, personaId, senses, roles: inputs.roles, presentPersonas: holdings.presentPersonas },
    resolved,
  );
  const evidence = { kind: resolved.kind, objectIds: result.objectIds, versions: result.versions };
  if (!result.ok) return { ...result, evidence };
  const next = createWorldState({ ...result.state, revision: state.revision + 1n });
  return {
    ok: true as const,
    evidence,
    ...(laden && { laden: true as const }),
    next,
    inventory: publicVisitorInventory(
      installed.policy,
      { state: next, possessions: result.possessions },
      resolved.kind === "crossSpace" ? resolved.spaceId : spaceId,
      { personaId, senses },
    ),
    payload: {
      action: resolved,
      witnesses: resolved.kind === "crossSpace" ? [] : mobilityWitnesses(state, spaceId),
      spaceId,
      personaId,
      revision: next.revision.toString(),
      simulationTime: next.simulationTime.toString(),
      ...evidence,
    },
  };
}

function mobilityWitnesses(state: WorldState, spaceId: SpaceId) {
  return state.entities
    .filter(
      (actor) =>
        actor.spaceId === spaceId &&
        (actor.needs || actor.conversationMode) &&
        (!actor.lifecycle || actor.lifecycle.status === "active"),
    )
    .map((actor) => actor.objectId)
    .sort();
}

type MobilityPayload = Extract<ReturnType<typeof movePossessions>, { ok: true }>["payload"];

/**
 * Puts down everything `personaId` holds where they stand, one ordinary drop for each, as they leave
 * the world. No binding is consulted, so leaving is never refused for what is held. Others may share
 * the persona, each in a place of their own: what they hold elsewhere stays with them.
 */
export function putDownPossessions(
  state: WorldState,
  possessions: readonly Possession[],
  personaId: WorldPersonaId,
  spaceId: SpaceId,
) {
  const here = new Set(
    state.entities.filter((entity) => entity.spaceId === spaceId).map(({ objectId }) => objectId),
  );
  const held = visitorInventory(possessions, personaId).filter((objectId) => here.has(objectId));
  if (held.length === 0) return;
  const witnesses = mobilityWitnesses(state, spaceId);
  const payloads = held.map((objectId, index): MobilityPayload => {
    const moving = new Set([objectId]);
    for (const id of moving)
      for (const entity of state.entities)
        if (entity.containment?.containerId === id) moving.add(entity.objectId);
    return {
      action: { kind: "drop", objectId },
      witnesses,
      spaceId,
      personaId,
      revision: (state.revision + BigInt(index + 1)).toString(),
      simulationTime: state.simulationTime.toString(),
      kind: "drop",
      objectIds: [...moving],
      versions: [],
    };
  });
  return {
    payloads,
    evidence: {
      kind: "drop",
      objectIds: payloads.flatMap(({ objectIds }) => objectIds),
      versions: [],
    },
    next: createWorldState({ ...state, revision: state.revision + BigInt(held.length) }),
  };
}

/** Apply only the recorded physical effects. Possessions fold separately by object and timeline. */
export function replayMobility(state: WorldState, payload: unknown): WorldState {
  const event = payload as MobilityPayload;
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
