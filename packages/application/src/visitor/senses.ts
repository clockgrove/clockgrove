import {
  type CommandId,
  decodeOpaqueId,
  type EventId,
  type ObjectId,
  type SpaceId,
  sentenceName,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import {
  entityIsActive,
  findEntity,
  lightProperties,
  observerCandidates,
  type WorldBehaviorPolicy,
  type WorldState,
} from "@clockgrove/domain";
import {
  burningSpaces,
  decideLivingSense,
  declaredActors,
  type HeardSound,
  identifiableItem,
  livingLook,
  lookAsVisitor,
  type MobilityState,
  nameReading,
  playerMap,
  replayVisitorSense,
  residentUses,
  type SoundHearing,
  standingSoundChanges,
  standingSoundHeard,
  standingSoundListener,
  type ThingLookup,
  type VisitorMap,
  type VisitorSenseFact,
  type VisitorSenses,
  type VisitorTransition,
  visitorBodySenses,
  visitorItem,
  visitorItemById,
  type WorldPerceptionPolicy,
} from "@clockgrove/kernel";
import type { JournalEventDraft } from "../journal.js";
import type { StoredEvent } from "../journal-reader.js";
import { computePayloadHash } from "../journal-verification.js";
import { PartitionStateIntegrityError } from "../partition-state.js";
import { VISITOR_HEARING, VISITOR_SENSE } from "./events.js";
import type { VisitorFactEvent } from "./family.js";
import {
  fuelChange,
  type fuelChanges,
  isLightSeen,
  type LightSeen,
  witnessedLight,
} from "./lights.js";
import { isRecord } from "./reading.js";

type SenseAction = Parameters<typeof decideLivingSense>[3];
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
    readonly distanceM?: number;
    /** The exit it was heard through then; absent when it was in the listener's room. */
    readonly exit?: string;
  };
interface ResidentHearing {
  readonly observers: readonly string[];
  readonly spaceId: string;
  readonly remote: boolean;
  readonly standingSound: string;
}

// Private progress evidence only. A departure changes no physical fact about the things seen.
type Departure = {
  kind: "departure-view";
  personaId: WorldPersonaId;
  from: SpaceId;
  handles: string[];
  exits: string[];
};

type Draft = Pick<
  JournalEventDraft<
    typeof VISITOR_SENSE | typeof VISITOR_HEARING,
    Sense | Hearing | ResidentHearing | LightSeen | Departure
  >,
  "schemaVersion" | "eventId" | "type" | "privacyClass" | "payload" | "payloadHash"
>;

type Evidence = Hearing & { readonly eventId: EventId; readonly own: boolean };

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
  readonly live?: Pick<import("../live-partition.js").LivePartition, "occupants" | "thing">;
  readonly asked?: ObjectId;
  readonly flame?: { readonly target: string; readonly burning: boolean };
  readonly perceivers?: WorldPerceptionPolicy;
  readonly processes?: WorldBehaviorPolicy["processes"];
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

export function lightSupplyEmpty(
  state: WorldState,
  processes: WorldBehaviorPolicy["processes"],
  objectId: ObjectId,
) {
  return (
    processes?.some(
      ({ command }) =>
        command.type === "amount.settle" &&
        command.payload.change === "use" &&
        command.payload.objectId === objectId &&
        command.payload.when?.burning,
    ) && state.entities.find((thing) => thing.objectId === objectId)?.resource?.quantity === 0
  );
}

/** Complete an authorized act with the locked before-state and post-act listener anchors. */
export function settleVisitorSenses(input: Settlement) {
  return settle(input);
}

/** A physical act looks up sources and flames by id and listeners by room. */
type PhysicalSettlement = Omit<Settlement, keyof Visitor | "spaceId" | "current" | "action"> &
  Attribution & {
    readonly occupants: (room: string) => readonly string[];
    readonly before: ThingLookup;
    readonly assignments: Pick<WorldState, "games">;
    readonly beforePlacement?: WorldState;
    readonly fuel?: ReturnType<typeof fuelChanges>;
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
  const stopped: string[] = [];
  const recognized: string[] = [];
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
    if ("commandId" in payload)
      hearings.push({ ...payload, eventId, own: sameVisitor(payload, input) });
  }
  let lightOutcome: string | undefined;
  const found: ({ id: ObjectId; name: string } & ReturnType<typeof nameReading>)[] = [];
  let after: WorldState | ThingLookup = before;
  if ("after" in action) {
    after = action.after;
    if (action.kind === "move" && "current" in input) {
      const {
        personaId,
        current: { state, possessions },
      } = input;
      const from = action.transition.fromSpaceId;
      if (policy.games?.some((game) => game.hints?.length || game.walkthroughHints)) {
        const observer = { personaId, senses };
        const view = lookAsVisitor(policy, from, state, possessions, observer);
        if (view.ok) {
          const scene = livingLook({
            state,
            view,
            sight: { policy, observer, possessions, anchor: from },
          });
          append(VISITOR_SENSE, {
            kind: "departure-view",
            personaId,
            from,
            handles: [...scene.view.entities, ...scene.carried, ...scene.made].map(
              (item) => item.id,
            ),
            exits: scene.ways.map((way) => way.name),
          });
        }
      }
      senses = replayVisitorSense(senses, crossing(action.transition, personaId));
    }
  } else if ("discovery" in action) {
    const fact = action.discovery;
    senses = replayVisitorSense(senses, fact);
    append(VISITOR_SENSE, fact);
    const item = visitorItemById(policy, fact.objectId)!;
    const view = visitorItem(policy, { personaId: fact.personaId, senses }, item, false)!;
    found.push({ id: view.id, name: view.name, ...nameReading(view) });
  } else {
    if (!("spaceId" in input)) throw new TypeError("Missing visitor anchor");
    const { personaId, spaceId, current } = input;
    const result = decideLivingSense(
      policy,
      current,
      { personaId, spaceId, senses },
      action,
      policy.games?.length ? (id) => recognized.push(id) : undefined,
    );
    if (!result.ok) return result;
    found.push(...result.found);
    for (const sensed of result.facts) {
      const fact =
        sensed.kind === "discovered" && !sensed.felt && action.kind === "touch"
          ? { ...sensed, touch: true as const }
          : sensed;
      if (
        fact.kind === "light-changed" &&
        fact.burning &&
        lightSupplyEmpty(current.state, input.processes, fact.objectId)
      )
        return {
          ok: false,
          code: "state-condition",
          reason: fact.light?.flame ? "There is no fuel left." : "Its supply is empty.",
        } as const;
      if (fact.kind === "moved") throw new TypeError("Unexpected sensory crossing");
      senses = replayVisitorSense(senses, fact);
      append(
        VISITOR_SENSE,
        fact.kind === "light-changed" && input.asked ? { ...fact, asked: input.asked } : fact,
      );
      if (fact.kind === "light-changed") {
        if (!input.asked && visitorBodySenses(input.policy).includes("sight")) {
          const lamp = identifiableItem(input.policy, input, fact.objectId, true);
          if (lamp)
            lightOutcome = `${sentenceName(lamp, true)} ${fact.burning ? "is now lit" : "went out"}.`;
        }
        const seen = witnessedLight(
          input,
          fact.objectId,
          fact.burning ? "light" : "put out",
          fact.burning ? senses : input.senses,
        );
        if (seen) append(VISITOR_SENSE, seen);
      }
    }
  }
  // Match the living body's projection between acts, before the journal is folded.
  if (senses.discoveries !== input.senses.discoveries)
    senses = {
      ...senses,
      shown: senses.discoveries
        .filter((d) => d.personaId === input.personaId)
        .map((d) => d.objectId),
    };
  if (input.flame && typeof after !== "function" && typeof before !== "function") {
    const { target, burning } = input.flame;
    const seen = witnessedLight(
      input,
      target,
      burning ? "light" : "put out",
      senses,
      burning ? after : before,
    );
    if (seen) append(VISITOR_SENSE, seen);
  }
  if ("fuel" in input && input.fuel) {
    for (const { before, id, action } of input.fuel) {
      const seen = witnessedLight(input, id, action, { ...input.senses, burning: [id] }, before);
      if (seen) append(VISITOR_SENSE, seen);
    }
  } else if (action.kind === "use" && typeof before !== "function" && typeof after !== "function") {
    const spent = new Set<ObjectId>();
    for (const id of input.senses.burning) {
      const change = fuelChange(findEntity(before.entities, id), findEntity(after.entities, id));
      if (!change) continue;
      if (change === "go out") spent.add(id);
      const seen = witnessedLight(input, id, change, input.senses);
      if (seen) append(VISITOR_SENSE, seen);
    }
    if (spent.size) senses = { ...senses, burning: senses.burning.filter((id) => !spent.has(id)) };
  }
  if (
    input.perceivers?.actors.length &&
    (action.kind === "placeInContainer" ||
      (action.kind === "use" && before.fastenings !== after.fastenings))
  ) {
    for (const id of input.senses.burning) {
      const now = typeof after === "function" ? after(id) : findEntity(after.entities, id);
      if (!now?.containment?.containerId || !now.burning) continue;
      const prior = typeof before === "function" ? before(id) : findEntity(before.entities, id);
      if (
        !prior ||
        !burningSpaces(before, input.senses, policy, id).length ||
        burningSpaces(after, senses, policy, id).length
      )
        continue;
      const seen = witnessedLight(input, id, "cover", input.senses);
      if (seen) append(VISITOR_SENSE, seen);
    }
  }
  if (policy.standingSounds?.length) {
    // The kernel keys its room lookup by persona. Give each authenticated anchor
    // a distinct local key and restore the real recipient before recording it.
    const recipients = new Map<WorldPersonaId, Visitor>();
    const rooms = new Map<WorldPersonaId, SpaceId>();
    let mover: { personaId: WorldPersonaId; fromSpaceId: SpaceId } | undefined;
    for (const listener of listeners) {
      const { personaId, principalId, worldMembershipId, spaceId } = listener;
      if (
        policy.bodies &&
        !visitorBodySenses(
          playerMap(policy, "current" in input ? input.current.state : input.assignments, listener),
        ).includes("hearing")
      )
        continue;
      const key = decodeOpaqueId(
        JSON.stringify([personaId, principalId, worldMembershipId]),
        "WorldPersonaId",
      );
      if (rooms.has(key)) throw new TypeError("Duplicate visitor anchor");
      recipients.set(key, { personaId, principalId, worldMembershipId });
      rooms.set(key, spaceId);
      if (action.kind === "move" && sameVisitor(input, listener))
        mover = { personaId: key, fromSpaceId: action.transition.fromSpaceId };
    }
    const resident: ResidentHearing[] = [];
    for (const hearing of standingSoundChanges(
      policy,
      commandId,
      rooms,
      new Set(burningSpaces(before, input.senses, policy)),
      new Set(burningSpaces(after, senses, policy)),
      {
        before,
        after,
        trackSource: true,
        ...(policy.games?.length &&
          "current" in input && { stopped: (id: string) => stopped.push(id) }),
        ...(mover && { crossing: mover }),
        ...residentListeners(input, before, after, resident),
      },
    )) {
      const { exit, distanceM } =
        standingSoundHeard(
          policy,
          hearing.soundId,
          hearing.spaceId,
          hearing.kind === "sound-stopped" ? before : after,
        ) ?? {};
      append(VISITOR_HEARING, {
        ...hearing,
        ...recipients.get(hearing.personaId)!,
        act: action.kind,
        ...(exit === undefined ? {} : { exit }),
        ...(distanceM === undefined ? {} : { distanceM }),
      });
    }
    for (const evidence of resident) append(VISITOR_HEARING, evidence);
  }
  return {
    ok: true,
    events,
    senses,
    found,
    lightOutcome,
    stopped,
    recognized,
    ownHearings: hearings.filter((hearing) => hearing.own),
    changes: visitorSoundChanges({ hearings }, input),
  } as const;
}

/** Use the post-act room index. A physical step keeps that index on the live world. */
function residentListeners(
  input: Settlement | PhysicalSettlement,
  before: WorldState | ThingLookup,
  after: WorldState | ThingLookup,
  evidence: ResidentHearing[],
) {
  if (!input.policy.standingSounds?.length || !input.perceivers?.actors.length) return {};
  const declared = declaredActors(input.perceivers);
  const listens = standingSoundListener(input.perceivers);
  const occupants =
    "occupants" in input
      ? input.occupants
      : (room: string) => {
          const local = "after" in input.action ? input.action.after : input.current.state;
          const ids = observerCandidates(local.entities, { room });
          // The selected place owns residents who moved or disappeared in this act.
          const remote = input.live
            ?.occupants(room)
            .filter((id) => !findEntity(input.current.state.entities, id));
          return remote?.length ? [...ids, ...remote] : ids;
        };
  return {
    reached(
      room: string,
      stopped: boolean,
      heard: () => HeardSound,
      words: string,
      continuousFrom?: string,
    ) {
      const observers = occupants(room)
        .filter((id) => {
          if (!declared.has(id) || !listens(id)) return false;
          const remote =
            "current" in input && !findEntity(input.current.state.entities, id)
              ? input.live?.thing(id)
              : undefined;
          if (continuousFrom !== undefined) {
            const prior =
              typeof before === "function"
                ? before(id)
                : (findEntity(before.entities, id) ?? remote);
            if (prior?.spaceId === continuousFrom) return false;
          }
          const entity =
            typeof after === "function" ? after(id) : (findEntity(after.entities, id) ?? remote);
          return entity && entityIsActive(entity) && residentUses(input.policy, entity, "hearing");
        })
        .sort();
      if (!observers.length) return;
      const { text, sound, exit, distanceM } = heard();
      const from = exit && text === sound ? ` It came from ${exit}.` : "";
      evidence.push({
        observers,
        spaceId: room,
        remote: distanceM !== undefined,
        standingSound: `I heard a sound ${stopped ? "stop" : "start again"}: ${text}${from} ${words}`,
      });
    },
  };
}

function malformed(): never {
  throw new PartitionStateIntegrityError("malformed-document");
}

function isAct(value: unknown): value is Act {
  return (
    value === "listen" ||
    value === "touch" ||
    value === "smell" ||
    value === "taste" ||
    value === "light" ||
    value === "extinguish" ||
    value === "hide" ||
    physicalActs.some((act) => act === value)
  );
}

/** The verified payload of a visitor's private event of `type`. */
function privatePayload(event: VisitorFactEvent, type: string) {
  const { payload, payloadHash } = event;
  if (event.type !== type || !isRecord(payload) || computePayloadHash(payload) !== payloadHash)
    return malformed();
  return payload;
}

export function isResidentEvidence(event: VisitorFactEvent) {
  return isResidentHearing(event) || isLightSeen(event);
}

export function isResidentHearing(event: VisitorFactEvent): boolean {
  return event.type === VISITOR_HEARING && isRecord(event.payload) && "observers" in event.payload;
}

/** Resident evidence never has a visitor identity or the act that caused it. */
export function residentHearing(event: VisitorFactEvent): ResidentHearing | undefined {
  if (!isResidentHearing(event)) return;
  const { observers, spaceId, remote, standingSound } = privatePayload(event, VISITOR_HEARING);
  if (
    !Array.isArray(observers) ||
    !observers.every((id) => typeof id === "string") ||
    typeof spaceId !== "string" ||
    typeof remote !== "boolean" ||
    typeof standingSound !== "string"
  )
    return malformed();
  return { observers, spaceId, remote, standingSound };
}

/** What a `visitor.sense` event says the visitor found, hid by, lit or put out. */
export function decodeVisitorSense(event: VisitorFactEvent): Sense | Departure {
  const payload = privatePayload(event, VISITOR_SENSE);
  const personaId = decodeOpaqueId(payload.personaId, "WorldPersonaId");
  const { kind, burning } = payload;
  const count = Object.keys(payload).length;
  if (personaId !== event.attribution?.personaId) return malformed();
  if (kind === "departure-view" && count === 5) {
    const { handles, exits } = payload;
    const strings = (items: unknown): items is string[] =>
      Array.isArray(items) && items.every((item) => typeof item === "string");
    if (!strings(handles) || !strings(exits)) return malformed();
    return { kind, personaId, from: decodeOpaqueId(payload.from, "SpaceId"), handles, exits };
  }
  const objectId = decodeOpaqueId(payload.objectId, "ObjectId");
  if (kind === "discovered" && payload.touch === true && count === 4)
    return { kind, personaId, objectId, touch: true };
  if (kind === "discovered" && payload.felt === true && count === 4)
    return { kind, personaId, objectId, felt: true };
  if ((kind === "discovered" || kind === "hid") && count === 3)
    return { kind, personaId, objectId };
  if (kind === "light-changed" && typeof burning === "boolean") {
    const light = burning ? lightProperties.safeParse(payload.light).data : undefined;
    const asked = payload.asked !== undefined;
    if (burning === !!light && count === 4 + Number(asked) + Number(burning))
      return {
        kind,
        personaId,
        objectId,
        burning,
        ...(light && { light }),
        ...(asked && { asked: decodeOpaqueId(payload.asked, "ObjectId") }),
      };
  }
  return malformed();
}

/** What a `visitor.hearing` event says its one listener heard, and by whose act. */
export function decodeVisitorHearing(
  event: VisitorFactEvent & {
    readonly eventId: string;
    readonly commandId: string;
    readonly sequence: string;
  },
): Evidence {
  const payload = privatePayload(event, VISITOR_HEARING);
  const { kind, soundId, commandId, text, act, exit, distanceM } = payload;
  if (
    (distanceM !== undefined &&
      (typeof distanceM !== "number" || !Number.isSafeInteger(distanceM) || distanceM < 2)) ||
    (exit === undefined ? 9 : 10) + Number(distanceM !== undefined) !==
      Object.keys(payload).length ||
    (exit !== undefined && typeof exit !== "string") ||
    (kind !== "sound-stopped" && kind !== "sound-returned") ||
    typeof soundId !== "string" ||
    commandId !== event.commandId ||
    typeof text !== "string" ||
    !isAct(act)
  )
    return malformed();
  const listener = {
    personaId: decodeOpaqueId(payload.personaId, "WorldPersonaId"),
    principalId: decodeOpaqueId(payload.principalId, "PrincipalId"),
    worldMembershipId: decodeOpaqueId(payload.worldMembershipId, "WorldMembershipId"),
  };
  const own = event.attribution !== undefined && sameVisitor(listener, event.attribution);
  // Journal IDs contain the command ID. Cite just this perception for another listener.
  return {
    ...listener,
    own,
    kind,
    eventId: decodeOpaqueId(own ? event.eventId : `hearing:${event.sequence}`, "EventId"),
    spaceId: decodeOpaqueId(payload.spaceId, "SpaceId"),
    soundId,
    commandId: decodeOpaqueId(commandId, "CommandId"),
    text,
    act,
    ...(distanceM === undefined ? {} : { distanceM }),
    ...(typeof exit === "string" ? { exit } : {}),
  };
}

/** The same listener-only projection serves command answers, the feed and historical Why. */
export function visitorSoundChanges(
  history: { readonly hearings: readonly Evidence[] },
  visitor: Attribution,
) {
  return history.hearings
    .filter((h) => sameVisitor(h, visitor))
    .map(({ kind, text, commandId, act, eventId, own }) => ({
      kind,
      text,
      ...(own && { cause: commandId, act }),
      eventId,
    }));
}
