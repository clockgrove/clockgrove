import {
  type AttributionEnvelope,
  decodeOpaqueId,
  type ObjectId,
  type PrincipalId,
  type SpaceId,
  type WorldMembershipId,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import {
  emptyVisitorSenses,
  replayVisitorSense,
  type SoundHearing,
  type VisitorMap,
  type VisitorObserver,
  type VisitorSenseFact,
  visitorDark,
  visitorItem,
} from "@clockgrove/kernel";
import { computePayloadHash } from "./journal-verification.js";
import { PartitionStateIntegrityError } from "./partition-state.js";

export function usesVisitorSenses(policy: VisitorMap) {
  return (
    !!policy.standingSounds?.length ||
    policy.spaces.some((s) => s.dark) ||
    policy.entities.some((e) => e.light || e.discoverBy || e.group)
  );
}

export function publicVisitorInventory(
  policy: VisitorMap,
  state: WorldState,
  visitor: VisitorObserver & { spaceId: SpaceId },
  inventory: readonly ObjectId[],
) {
  const lit = !visitorDark(policy, visitor.spaceId, state, visitor.senses);
  const items = new Map(policy.entities.map((item) => [item.id, item]));
  const ids = new Set<ObjectId>();
  for (const id of inventory) {
    const item = items.get(id);
    const visible = item ? visitorItem(policy, visitor, item, lit)?.id : id;
    if (visible) ids.add(visible);
  }
  return [...ids];
}

type FactEvent = { payload: unknown; payloadHash: string };

function malformed(): never {
  throw new PartitionStateIntegrityError("malformed-document");
}

function verified(event: FactEvent) {
  const { payload } = event;
  if (
    !payload ||
    typeof payload !== "object" ||
    computePayloadHash(payload) !== event.payloadHash ||
    !("kind" in payload)
  )
    return malformed();
  return payload;
}

export type ListenerHearing = SoundHearing & {
  principalId: PrincipalId;
  worldMembershipId: WorldMembershipId;
};

export function personalHearing(
  hearing: ListenerHearing,
  actor: Pick<AttributionEnvelope, "principalId" | "worldMembershipId" | "personaId">,
) {
  const { principalId, worldMembershipId, ...sound } = hearing;
  return principalId === actor.principalId &&
    worldMembershipId === actor.worldMembershipId &&
    sound.personaId === actor.personaId
    ? sound
    : undefined;
}

export function decodeVisitorHearing(event: FactEvent): ListenerHearing {
  const payload = verified(event);
  if (
    (payload.kind !== "sound-stopped" && payload.kind !== "sound-returned") ||
    !("soundId" in payload) ||
    typeof payload.soundId !== "string" ||
    !("text" in payload) ||
    typeof payload.text !== "string" ||
    !("personaId" in payload) ||
    !("spaceId" in payload) ||
    !("commandId" in payload) ||
    !("principalId" in payload) ||
    !("worldMembershipId" in payload) ||
    Object.keys(payload).length !== 8
  )
    return malformed();
  return {
    kind: payload.kind,
    soundId: payload.soundId,
    principalId: decodeOpaqueId(payload.principalId, "PrincipalId"),
    worldMembershipId: decodeOpaqueId(payload.worldMembershipId, "WorldMembershipId"),
    text: payload.text,
    personaId: decodeOpaqueId(payload.personaId, "WorldPersonaId"),
    spaceId: decodeOpaqueId(payload.spaceId, "SpaceId"),
    commandId: decodeOpaqueId(payload.commandId, "CommandId"),
  };
}

export function decodeVisitorSense(event: FactEvent) {
  const payload = verified(event);
  const { kind } = payload;
  if (
    (kind !== "light" && kind !== "extinguish" && kind !== "listen" && kind !== "touch") ||
    !("facts" in payload) ||
    !Array.isArray(payload.facts) ||
    Object.keys(payload).length !== 2
  )
    return malformed();
  const facts = payload.facts.map((fact: unknown): VisitorSenseFact => {
    if (
      !fact ||
      typeof fact !== "object" ||
      !("kind" in fact) ||
      !("personaId" in fact) ||
      !("objectId" in fact)
    )
      return malformed();
    const personaId = decodeOpaqueId(fact.personaId, "WorldPersonaId");
    const objectId = decodeOpaqueId(fact.objectId, "ObjectId");
    if (kind === "listen" || kind === "touch") {
      if (fact.kind !== "discovered" || Object.keys(fact).length !== 3) return malformed();
      return { kind: fact.kind, personaId, objectId };
    }
    if (
      fact.kind !== "light-changed" ||
      !("burning" in fact) ||
      fact.burning !== (kind === "light") ||
      Object.keys(fact).length !== 4
    )
      return malformed();
    return { kind: fact.kind, personaId, objectId, burning: kind === "light" };
  });
  return { kind, facts };
}

export function replayVisitorSenses(
  rows: readonly (FactEvent & { type: string })[],
  personaId: WorldPersonaId,
) {
  let senses = emptyVisitorSenses;
  const hearings: SoundHearing[] = [];
  for (const row of rows) {
    if (row.type === "VisitorHearing") {
      const {
        principalId: _principal,
        worldMembershipId: _membership,
        ...hearing
      } = decodeVisitorHearing(row);
      if (hearing.personaId === personaId) hearings.push(hearing);
    } else if (row.type === "VisitorSense") {
      for (const fact of decodeVisitorSense(row).facts)
        if (fact.kind === "light-changed" || fact.personaId === personaId)
          senses = replayVisitorSense(senses, fact);
    } else {
      const p = verified(row);
      if (
        p.kind !== "moved" ||
        !("fromSpaceId" in p) ||
        !("spaceId" in p) ||
        !("exit" in p) ||
        typeof p.exit !== "string"
      )
        return malformed();
      senses = replayVisitorSense(senses, {
        kind: "moved",
        personaId,
        fromSpaceId: decodeOpaqueId(p.fromSpaceId, "SpaceId"),
        spaceId: decodeOpaqueId(p.spaceId, "SpaceId"),
        exit: p.exit,
      });
    }
  }
  return { senses, hearings };
}
