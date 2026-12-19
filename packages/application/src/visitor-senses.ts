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
  type MobilityState,
  replayVisitorSense,
  type SoundHearing,
  standingSoundChanges,
  type VisitorMap,
  type VisitorSenseFact,
  type VisitorSenses,
  type VisitorTransition,
} from "@clockgrove/kernel";
import { VISITOR_HEARING, VISITOR_SENSE, VISITOR_TRANSITION } from "./event-registry.js";
import type { JournalEventDraft } from "./journal.js";
import type { StoredEvent } from "./journal-reader.js";
import { computePayloadHash } from "./journal-verification.js";
import { PartitionStateIntegrityError } from "./partition-state.js";
import { decodeVisitorTransition } from "./visitor-command.js";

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
] as const;
type PhysicalAct = (typeof physicalActs)[number];
type Act = SenseAction["kind"] | PhysicalAct;
type Sense = Exclude<VisitorSenseFact, { kind: "moved" }>;
type Hearing = SoundHearing & { readonly act: Act };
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

type Settlement = {
  readonly policy: VisitorMap;
  readonly current: MobilityState;
  readonly senses: VisitorSenses;
  readonly commandId: CommandId;
  readonly personaId: WorldPersonaId;
  readonly spaceId: SpaceId;
  readonly listeners: ReadonlyMap<WorldPersonaId, SpaceId>;
  readonly firstEventIndex: number;
  readonly action:
    | SenseAction
    | {
        readonly kind: "move";
        readonly after: WorldState;
        readonly transition: Extract<VisitorTransition, { kind: "moved" }>;
      }
    | { readonly kind: Exclude<PhysicalAct, "move">; readonly after: WorldState };
};

/** Complete an authorized act with the locked before-state and post-act listener anchors. */
export function settleVisitorSenses(input: Settlement) {
  const { policy, current, commandId, personaId, spaceId, listeners, action } = input;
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
  let after = current.state;
  if ("after" in action) {
    after = action.after;
    if (action.kind === "move")
      senses = replayVisitorSense(senses, crossing(action.transition, personaId));
  } else {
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
    for (const hearing of standingSoundChanges(
      policy,
      commandId,
      listeners,
      new Set(burningSpaces(current.state, input.senses)),
      new Set(burningSpaces(after, senses)),
    )) {
      append(VISITOR_HEARING, { ...hearing, act: action.kind });
    }
  }
  return {
    ok: true,
    events,
    senses,
    found,
    changes: visitorSoundChanges({ hearings }, personaId),
  } as const;
}

type RecordRow = Pick<
  StoredEvent,
  "schemaVersion" | "eventId" | "commandId" | "type" | "privacyClass" | "payloadHash" | "payload"
> & { readonly attribution: Pick<StoredEvent["attribution"], "personaId"> };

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
  const actorId = decodeOpaqueId(row.attribution.personaId, "WorldPersonaId");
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
  if (
    row.type === VISITOR_HEARING &&
    count === 7 &&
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
      spaceId: decodeOpaqueId(payload.spaceId, "SpaceId"),
      soundId: payload.soundId,
      commandId: decodeOpaqueId(payload.commandId, "CommandId"),
      text: payload.text,
      act: payload.act,
    };
  }
  return malformed();
}

/** Fold scoped visitor records in partition order. Keep hearing evidence addressable by event ID. */
export function replayVisitorSenses(initial: VisitorSenses, rows: readonly RecordRow[]) {
  let senses = initial;
  const hearings: Evidence[] = [];
  for (const row of rows) {
    if (row.type === VISITOR_TRANSITION) {
      if (row.schemaVersion !== 2) return malformed();
      const transition = decodeVisitorTransition(row);
      if (transition.kind === "moved") {
        senses = replayVisitorSense(
          senses,
          crossing(transition, decodeOpaqueId(row.attribution.personaId, "WorldPersonaId")),
        );
      }
      continue;
    }
    const fact = decodePrivateFact(row);
    if ("commandId" in fact)
      hearings.push({ ...fact, eventId: decodeOpaqueId(row.eventId, "EventId") });
    else senses = replayVisitorSense(senses, fact);
  }
  return { senses, hearings };
}

/** The same listener-only projection serves command answers, the feed and historical Why. */
export function visitorSoundChanges(
  history: { readonly hearings: readonly Evidence[] },
  personaId: WorldPersonaId,
) {
  return history.hearings
    .filter((h) => h.personaId === personaId)
    .map(({ kind, text, commandId, act, eventId }) => ({
      kind,
      text,
      cause: commandId,
      act,
      eventId,
    }));
}
