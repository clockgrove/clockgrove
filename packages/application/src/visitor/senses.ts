import {
  type CommandId,
  decodeOpaqueId,
  type EventId,
  type ObjectId,
  type SpaceId,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import {
  burningSpaces,
  decideVisitorSense,
  emptyVisitorSenses,
  type MobilityState,
  replayVisitorSense,
  type SoundHearing,
  standingSoundChanges,
  standingSoundHeard,
  type ThingLookup,
  type VisitorMap,
  type VisitorSenseFact,
  type VisitorSenses,
  type VisitorTransition,
  visitorItem,
  visitorItemById,
} from "@clockgrove/kernel";
import type { JournalEventDraft } from "../journal.js";
import type { StoredEvent } from "../journal-reader.js";
import { computePayloadHash } from "../journal-verification.js";
import { PartitionStateIntegrityError } from "../partition-state.js";
import { VISITOR_HEARING, VISITOR_SENSE, VISITOR_TRANSITION } from "./events.js";
import { decodeVisitorTransition } from "./transitions.js";

type SenseAction = Parameters<typeof decideVisitorSense>[3];
const physicalActs = [
  "move",
  "pickup",
  "drop",
  "give",
  "placeInContainer",
  "removeFromContainer",
  "use",
  "referee",
  "ask",
] as const;
type PhysicalAct = (typeof physicalActs)[number];
type Act = SenseAction["kind"] | PhysicalAct;
type Sense = Exclude<VisitorSenseFact, { kind: "moved" }>;
type Attribution = Pick<
  StoredEvent["attribution"],
  "principalId" | "worldMembershipId" | "personaId"
>;
type Visitor = Required<Attribution>;
type Listener = Visitor & { readonly spaceId: SpaceId };
type Hearing = SoundHearing &
  Visitor & {
    readonly act: Act;
    /** The exit it was heard through then; absent when it was in the listener's room. */
    readonly exit?: string;
  };
type Draft = Pick<
  JournalEventDraft<typeof VISITOR_SENSE | typeof VISITOR_HEARING, Sense | Hearing>,
  "schemaVersion" | "eventId" | "type" | "privacyClass" | "payload" | "payloadHash"
>;

type Evidence = Hearing & { readonly eventId: EventId };

function crossing(
  transition: Extract<VisitorTransition, { kind: "moved" }>,
  personaId: WorldPersonaId,
) {
  const { kind, fromSpaceId, spaceId, exit } = transition;
  return { kind, fromSpaceId, spaceId, exit, personaId };
}

function sameVisitor(a: Attribution, b: Attribution) {
  return (
    a.personaId === b.personaId &&
    a.principalId === b.principalId &&
    a.worldMembershipId === b.worldMembershipId
  );
}

type Settlement = Visitor & {
  readonly policy: VisitorMap;
  readonly current: MobilityState;
  readonly senses: VisitorSenses;
  readonly commandId: CommandId;
  readonly spaceId: SpaceId;
  readonly listeners: readonly Listener[];
  readonly firstEventIndex: number;
  readonly action:
    | SenseAction
    | { readonly kind: "referee"; readonly discovery: Extract<Sense, { kind: "discovered" }> }
    | {
        readonly kind: "move";
        readonly after: WorldState;
        readonly transition: Extract<VisitorTransition, { kind: "moved" }>;
      }
    | { readonly kind: Exclude<PhysicalAct, "move">; readonly after: WorldState };
};

/** Complete an authorized act with the locked before-state and post-act listener anchors. */
export function settleVisitorSenses(input: Settlement) {
  return settle(input);
}

/** An act of no visitor: it reads only the things that sound or burn, before it and after. */
type PhysicalSettlement = Omit<Settlement, keyof Visitor | "spaceId" | "current" | "action"> &
  Attribution & {
    readonly before: ThingLookup;
    readonly action: { readonly kind: Exclude<PhysicalAct, "move">; readonly after: ThingLookup };
  };

export function settlePhysicalSounds(input: PhysicalSettlement) {
  return settle(input);
}

function settle(input: Settlement | PhysicalSettlement) {
  const { policy, commandId, listeners, action } = input;
  const before = "current" in input ? input.current.state : input.before;
  let senses = input.senses;
  const events: Draft[] = [];
  const hearings: Evidence[] = [];
  function append(type: Draft["type"], payload: Draft["payload"]) {
    const eventId = decodeOpaqueId(
      `${commandId}:event:${input.firstEventIndex + events.length}`,
      "EventId",
    );
    events.push({
      schemaVersion: 2,
      type,
      eventId,
      privacyClass: "operator_evidence",
      payload,
      payloadHash: computePayloadHash(payload),
    });
    if ("commandId" in payload) hearings.push({ ...payload, eventId });
  }
  const found: { id: ObjectId; name: string }[] = [];
  let after: WorldState | ThingLookup = before;
  if ("after" in action) {
    after = action.after;
    if (action.kind === "move")
      senses = replayVisitorSense(senses, crossing(action.transition, input.personaId!));
  } else if ("discovery" in action) {
    const fact = action.discovery;
    senses = replayVisitorSense(senses, fact);
    append(VISITOR_SENSE, fact);
    const item = visitorItemById(policy, fact.objectId)!;
    const { id, name } = visitorItem(policy, { personaId: fact.personaId, senses }, item, false)!;
    found.push({ id, name });
  } else {
    if (!("spaceId" in input)) throw new TypeError("Missing visitor anchor");
    const { personaId, spaceId, current } = input;
    const result = decideVisitorSense(policy, current, { personaId, spaceId, senses }, action);
    if (!result.ok) return result;
    found.push(...result.found);
    for (const fact of result.facts) {
      if (fact.kind === "moved") throw new TypeError("Unexpected sensory crossing");
      senses = replayVisitorSense(senses, fact);
      append(VISITOR_SENSE, fact);
    }
  }
  if (policy.standingSounds?.length) {
    // The kernel keys its room lookup by persona. Give each authenticated anchor
    // a distinct local key and restore the real recipient before recording it.
    const recipients = new Map<WorldPersonaId, Visitor>();
    const rooms = new Map<WorldPersonaId, SpaceId>();
    for (const { personaId, principalId, worldMembershipId, spaceId } of listeners) {
      const key = decodeOpaqueId(
        JSON.stringify([personaId, principalId, worldMembershipId]),
        "WorldPersonaId",
      );
      if (rooms.has(key)) throw new TypeError("Duplicate visitor anchor");
      recipients.set(key, { personaId, principalId, worldMembershipId });
      rooms.set(key, spaceId);
    }
    for (const hearing of standingSoundChanges(
      policy,
      commandId,
      rooms,
      new Set(burningSpaces(before, input.senses)),
      new Set(burningSpaces(after, senses)),
      { before, after },
    )) {
      const { exit } = standingSoundHeard(policy, hearing.soundId, hearing.spaceId, after) ?? {};
      append(VISITOR_HEARING, {
        ...hearing,
        ...recipients.get(hearing.personaId)!,
        act: action.kind,
        ...(exit === undefined ? {} : { exit }),
      });
    }
  }
  return {
    ok: true,
    events,
    senses,
    found,
    changes: visitorSoundChanges({ hearings }, input),
  } as const;
}

type RecordRow = Pick<
  StoredEvent,
  "schemaVersion" | "eventId" | "commandId" | "type" | "privacyClass" | "payloadHash" | "payload"
> & { readonly attribution: Attribution };

function malformed(): never {
  throw new PartitionStateIntegrityError("malformed-document");
}

function isAct(value: unknown): value is Act {
  return (
    value === "listen" ||
    value === "touch" ||
    value === "light" ||
    value === "extinguish" ||
    physicalActs.some((act) => act === value)
  );
}

function decodePrivateFact(row: RecordRow): Sense | Hearing {
  const { payload } = row;
  if (
    row.schemaVersion !== 2 ||
    row.privacyClass !== "operator_evidence" ||
    !payload ||
    typeof payload !== "object" ||
    !("kind" in payload) ||
    !("personaId" in payload) ||
    computePayloadHash(payload) !== row.payloadHash
  )
    return malformed();
  const actorId = row.attribution.personaId;
  const personaId = decodeOpaqueId(payload.personaId, "WorldPersonaId");
  const count = Object.keys(payload).length;
  if (row.type === VISITOR_SENSE && personaId === actorId && "objectId" in payload) {
    const objectId = decodeOpaqueId(payload.objectId, "ObjectId");
    if (payload.kind === "discovered" && count === 3)
      return { kind: payload.kind, personaId, objectId };
    if (
      payload.kind === "light-changed" &&
      count === 4 &&
      "burning" in payload &&
      typeof payload.burning === "boolean"
    )
      return { kind: payload.kind, personaId, objectId, burning: payload.burning };
  }
  // A hearing journaled before its exit was recorded has none.
  const exit = "exit" in payload ? payload.exit : undefined;
  if (
    row.type === VISITOR_HEARING &&
    (exit === undefined ? count === 9 : count === 10 && typeof exit === "string") &&
    "principalId" in payload &&
    "worldMembershipId" in payload &&
    (payload.kind === "sound-stopped" || payload.kind === "sound-returned") &&
    "spaceId" in payload &&
    "soundId" in payload &&
    typeof payload.soundId === "string" &&
    "commandId" in payload &&
    payload.commandId === row.commandId &&
    "text" in payload &&
    typeof payload.text === "string" &&
    "act" in payload &&
    isAct(payload.act)
  ) {
    return {
      kind: payload.kind,
      personaId,
      principalId: decodeOpaqueId(payload.principalId, "PrincipalId"),
      worldMembershipId: decodeOpaqueId(payload.worldMembershipId, "WorldMembershipId"),
      spaceId: decodeOpaqueId(payload.spaceId, "SpaceId"),
      soundId: payload.soundId,
      commandId: decodeOpaqueId(payload.commandId, "CommandId"),
      text: payload.text,
      act: payload.act,
      ...(typeof exit === "string" ? { exit } : {}),
    };
  }
  return malformed();
}

/** Fold scoped visitor records in partition order. Keep hearing evidence addressable by event ID. */
export function replayVisitorSenses<Row extends RecordRow>(
  visitor: Visitor | undefined,
  rows: readonly Row[],
  onChange?: (row: Row, senses: VisitorSenses) => void,
) {
  let senses = emptyVisitorSenses;
  const hearings: Evidence[] = [];
  for (const row of rows) {
    const before = senses;
    if (row.type !== VISITOR_HEARING) {
      decodeOpaqueId(row.attribution.principalId, "PrincipalId");
      decodeOpaqueId(row.attribution.worldMembershipId, "WorldMembershipId");
      decodeOpaqueId(row.attribution.personaId, "WorldPersonaId");
    }
    if (row.type === VISITOR_TRANSITION) {
      if (row.schemaVersion !== 2) return malformed();
      const transition = decodeVisitorTransition(row);
      if (transition.kind === "moved" && visitor && sameVisitor(row.attribution, visitor)) {
        senses = replayVisitorSense(senses, crossing(transition, visitor.personaId));
      }
    } else {
      const fact = decodePrivateFact(row);
      if ("commandId" in fact)
        hearings.push({ ...fact, eventId: decodeOpaqueId(row.eventId, "EventId") });
      else if (fact.kind === "light-changed" || (visitor && sameVisitor(row.attribution, visitor)))
        senses = replayVisitorSense(senses, fact);
    }
    if (before !== senses) onChange?.(row, senses);
  }
  return { senses, hearings };
}

/** The same listener-only projection serves command answers, the feed and historical Why. */
export function visitorSoundChanges(
  history: { readonly hearings: readonly Evidence[] },
  visitor: Attribution,
) {
  return history.hearings
    .filter((h) => sameVisitor(h, visitor))
    .map(({ kind, text, commandId, act, eventId }) => ({
      kind,
      text,
      cause: commandId,
      act,
      eventId,
    }));
}
