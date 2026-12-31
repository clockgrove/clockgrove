import {
  type AudienceInclusionReason,
  COGNITIVE_PRIVACY_CLASS,
  type CognitiveEventDraft,
  DEFAULT_DEED_POLICY,
  type DeedPolicy,
  decodeCanonicalNode,
  decodeOpaqueId,
  decodePerceptionRecorded,
  PERCEPTION_RECORDED_SCHEMA_VERSION,
  type PerceivedEvent,
  type PerceptionRecordedPayload,
  type PlanClaim,
  soundBearing,
} from "@clockgrove/contracts";
import {
  deliveryChanges,
  type ElementChange,
  entityIsActive,
  findEntity,
  type Holder,
  type OwnershipPolicy,
  replayWorldEvents,
  sameCoordinates,
  shelterMatches,
  type WaySupport,
  type WorldEntity,
  type WorldEvent,
  type WorldState,
  withEntities,
  worldEventRole,
} from "@clockgrove/domain";
import { canonicalBytes } from "../canonical.js";
import { installedRules, declaredActors as membership } from "../perception/declarations.js";
import { elementImpressions } from "../perception/elements.js";
import { currentSenses, passageSenses } from "../perception/passages.js";
import {
  type AudienceReason,
  PERCEIVABLE_EVENT_TYPES,
  PERCEPTION_EVENT_VERSION,
  passiveSoundListener,
  RESOLVER_VERSION,
  resolveDelivery,
  resolveVisitorSpeechAudience,
  visitorSight,
} from "../perception/resolver.js";
import { sha256Hex } from "../perception/sha256.js";
import { sensesOf, visitorsOf } from "../visitor/bodies.js";
import { visitorDark } from "../visitor/light.js";
import type { CarryingMap } from "../visitor/loads.js";
import type { VisitorMap } from "../visitor/map.js";
import { visitorSoundComesBy } from "../visitor/sounds.js";
import { residentUses } from "../visitor/witnesses.js";
import {
  agreedTransfers,
  audibleDeed,
  type DoneDeed,
  deedIdOf,
  deedsOfEvent,
  installedDeedPolicy,
  type ObservedDeed,
  observeDeed,
  perceivedOfDeed,
} from "./deeds.js";
import { formClashEpisode, formDeedEpisode, formEpisode } from "./episodes.js";
import { marksInNewLight, readMarks } from "./traces.js";

/** The pack policy resource that declares a world's cognitive actors and their perception policy. */
// package-export
export const PERCEPTION_POLICY_TYPE = "clockgrove.perception-policy";

const PERCEIVABLE: ReadonlySet<string> = new Set(PERCEIVABLE_EVENT_TYPES);

/** The journal event type of a visitor's words (the application's `VISITOR_SPEECH`). */
const VISITOR_SPEECH_EVENT_TYPE = "VisitorSpeech";

/** Events that happen where their target is, whoever the command that made them is attributed to. */
const AT_THEIR_TARGET: ReadonlySet<string> = new Set<WorldEvent["type"]>([
  "object.created",
  "object.retired",
  "resource.offered",
  "amount.divided",
  "amount.joined",
]);

/** The outermost thing that `id` is inside, or itself: what is carried is where its carrier is. */
function outermost(entities: WorldState["entities"], id: string): string {
  const seen = new Set<string>();
  for (let at = id; !seen.has(at); ) {
    seen.add(at);
    const inside = findEntity(entities, at)?.containment?.containerId;
    if (inside === undefined) return at;
    at = inside;
  }
  return id;
}

/** A world's installed perception declaration. */
// package-export
export interface WorldPerceptionPolicy {
  readonly liftMap?: CarryingMap;
  readonly soundMap?: Pick<VisitorMap, "spaces">;
  /** `<resource id>@<version>` of the installed policy resource. */
  readonly policyVersion: string;
  readonly coveredMap?: Pick<VisitorMap, "spaces">;
  readonly darkRooms?: Readonly<Record<string, readonly string[]>>;
  readonly soundExits?: Readonly<Record<string, readonly string[]>>;
  readonly actors: readonly string[];
  /** By actor, the things and characters whose sound it knows from the next room. */
  readonly knownSounds?: Readonly<Record<string, readonly string[]>>;
  readonly modality: string;
  readonly modalities: Readonly<Record<string, string>>;
  /** The kernel audience resolver's policy (version 3). */
  readonly policy: Readonly<Record<string, unknown>>;
  /** What deeds weigh; absent, `DEFAULT_DEED_POLICY`. */
  readonly deeds?: DeedPolicy;
  /** Whose things are whose, as the pack's behavior policy says. */
  readonly ownership?: OwnershipPolicy;
}

// package-export
export function declaredActors(policy: WorldPerceptionPolicy) {
  return membership(policy);
}

const soundListeners = new WeakMap<object, (id: string) => boolean>();

// package-export
export function standingSoundListener({ policy }: WorldPerceptionPolicy) {
  return soundListeners.get(policy) ?? passiveSoundListener(policy);
}

/**
 * The perception declaration among a world's installed policies, or undefined when it has none. The
 * world-pack SDK validated it at install; a malformed one here throws rather than perceives.
 */
// package-export
export function perceptionPolicyOf(
  installed: readonly { readonly id: string; readonly version: number; readonly value: unknown }[],
): WorldPerceptionPolicy | undefined {
  const found = installed.filter(
    (entry) =>
      typeof entry.value === "object" &&
      entry.value !== null &&
      (entry.value as { type?: unknown }).type === PERCEPTION_POLICY_TYPE,
  );
  if (found.length === 0) return undefined;
  const [only] = found;
  const value = only?.value as
    | {
        schemaVersion?: unknown;
        actors?: unknown;
        knownSounds?: Readonly<Record<string, readonly string[]>>;
        modality?: unknown;
        modalities?: unknown;
        policy?: unknown;
      }
    | undefined;
  const modalities = value?.modalities;
  const policy = value?.policy;
  if (
    only === undefined ||
    found.length > 1 ||
    value?.schemaVersion !== 1 ||
    !Array.isArray(value.actors) ||
    !value.actors.every((actor) => typeof actor === "string") ||
    typeof value.modality !== "string" ||
    typeof modalities !== "object" ||
    modalities === null ||
    Array.isArray(modalities) ||
    !Object.values(modalities).every((modality) => typeof modality === "string") ||
    typeof policy !== "object" ||
    policy === null ||
    Array.isArray(policy)
  )
    throw new Error("installed perception policy malformed");
  // Installed resources have already passed the pack validator.
  const visitors = installed.find(
    ({ value }) => (value as { type?: unknown } | null)?.type === "clockgrove.visitor-policy",
  )?.value as CarryingMap | undefined;
  const deeds = installedDeedPolicy(installed);
  const behavior = installed.find(
    ({ value }) =>
      (value as { type?: unknown } | null)?.type === "clockgrove.world-behavior-policy",
  )?.value as { readonly policy: { readonly ownership?: OwnershipPolicy } } | undefined;
  const actors = Object.freeze([...value.actors] as string[]);
  membership({ actors });
  installedRules.add(policy);
  soundListeners.set(policy, passiveSoundListener(policy));
  return {
    ...(deeds === undefined ? {} : { deeds }),
    ...(behavior?.policy.ownership && { ownership: behavior.policy.ownership }),
    ...(visitors && {
      liftMap: visitors,
      soundMap: { spaces: visitors.spaces },
      ...passageSenses(visitors),
    }),
    ...(visitors?.spaces.some(
      (room) => room.darkWhen || room.exits.some((exit) => exit.way?.covers),
    ) && {
      coveredMap: { spaces: visitors.spaces },
    }),
    policyVersion: `${only.id}@${only.version}`,
    actors,
    ...(value.knownSounds && { knownSounds: value.knownSounds }),
    modality: value.modality,
    modalities: modalities as Record<string, string>,
    policy: policy as Record<string, unknown>,
  };
}

// package-export
export function roomAcoustics(policy: WorldPerceptionPolicy, spaceId: string, state?: WorldState) {
  const exits = currentSenses(policy, state).soundExits;
  return exits === undefined
    ? {}
    : {
        soundNeighbors: new Set(Object.hasOwn(exits, spaceId) ? exits[spaceId] : []),
      };
}

/** One committed kernel event, under its journal event ID and the command that wrote it. */
// package-export
export interface PerceptionSourceEvent {
  readonly eventId: string;
  readonly commandId: string;
  readonly kernelEvent: WorldEvent;
}

/**
 * A cognitive draft the perception pass records, a perception or the episode it formed, and the
 * command that wrote the perceived event.
 */
// package-export
export interface RecordedPerception {
  readonly commandId: string;
  readonly draft: CognitiveEventDraft;
}

/**
 * The perceptions of `events`, folded in order into `stateBefore`. Each perceivable event is resolved
 * against the state after it; a declared actor the resolver includes, or excludes as `inattentive`,
 * gets one perception, followed by the episode it forms when it is salient (`formEpisode`). Pure; a
 * refused or unaddressable event yields none.
 */
// package-export
export function worldPerceptions(
  stateBefore: WorldState,
  events: readonly PerceptionSourceEvent[],
  policy: WorldPerceptionPolicy,
): RecordedPerception[] {
  return foldWorldPerceptions(stateBefore, events, policy).perceptions;
}

/** `worldPerceptions` and the state after the last event. */
// package-export
export function foldWorldPerceptions(
  stateBefore: WorldState,
  events: readonly PerceptionSourceEvent[],
  policy: WorldPerceptionPolicy,
): { readonly perceptions: RecordedPerception[]; readonly state: WorldState } {
  const declared = declaredActors(policy);
  const perceptions: RecordedPerception[] = [];
  const agreed = agreedTransfers(events);
  let state = stateBefore;
  for (const source of events) {
    const done = agreed.has(source.eventId)
      ? []
      : deedsOfEvent(state, source.kernelEvent, policy.ownership);
    const before = state;
    state = replayWorldEvents(state, [source.kernelEvent]);
    const perceived = perceiveWorldEvent(state, source, policy, declared, done, before);
    perceptions.push(
      ...perceived.perceptions,
      ...perceived.episodes.map(({ commandId, draft }) => ({ commandId, draft })),
    );
  }
  return { perceptions, state };
}

/**
 * Build resolver input from the committed event and the state immediately after it.
 * Only perceivable, addressable sources supply an event. A shelter visit can still
 * inform cognition when no audience can be resolved.
 *
 * Resolve against `perceptionStateAtEvent(state)`. The resolver restricts
 * directed speech, teaching and leads to their targets. Callers must also enforce
 * `recipientId` for confrontations and demonstrations and apply the observer's privacy
 * ceiling before exposing participants or content.
 */
// package-export
export function worldPerceptionInput(
  state: WorldState,
  source: PerceptionSourceEvent,
  policy: WorldPerceptionPolicy,
) {
  const event = source.kernelEvent;
  if (!PERCEIVABLE.has(event.type)) return {};
  if (event.type === "shop.paid" && event.payload.purpose !== "sale") return {};
  if (event.type === "order.tried" && event.payload.fetched === undefined) return {};
  const entities = state.entities;
  const role = (name: "actor" | "target"): string | null => {
    if (
      name === "target" &&
      event.type === "shop.paid" &&
      event.payload.purpose === "sale" &&
      event.payload.stallOwnerId
    )
      return event.payload.goods.fromObjectId;
    const id =
      event.type === "lifecycle.died" && name === "actor"
        ? event.payload.objectId
        : worldEventRole(event, name);
    return id !== null && findEntity(entities, id) ? id : null;
  };
  const actorId = role("actor");
  const arrival =
    event.type === "movement.completed" ? observedArrivalTarget(state, actorId) : null;
  const targetId = arrival?.objectId ?? role("target");
  const result = {
    ...(actorId !== null && arrival?.kind === "shelter"
      ? { shelterVisit: { actorId, shelterId: arrival.objectId } }
      : {}),
  };
  const spaceOf = (id: string | null): string | null => {
    const entity = id === null ? undefined : findEntity(entities, id);
    return typeof entity?.spaceId === "string" ? entity.spaceId : null;
  };
  const subjectId =
    targetId !== null && AT_THEIR_TARGET.has(event.type) ? outermost(entities, targetId) : null;
  const spaceId = spaceOf(subjectId) ?? spaceOf(actorId) ?? spaceOf(targetId);
  if (spaceId === null || (actorId === null && targetId === null)) return result;
  const payload = event.payload as { readonly regionId?: unknown };
  const regionIds = typeof payload.regionId === "string" ? [payload.regionId] : [];
  // Words are heard, whatever sense the world's other events reach by, unless the policy says.
  const modality =
    event.type === "way.released" || event.type === "shop.paid"
      ? "sight"
      : (policy.modalities[event.type] ??
        (event.type === "character.called" ||
        event.type === "order.told" ||
        (event.type === "social.told" && event.payload.plan !== undefined)
          ? "sound"
          : policy.modality));
  const recipientId =
    event.type === "confrontation.resolved"
      ? event.payload.residentId
      : event.type === "social.demonstrated"
        ? event.payload.recipientId
        : undefined;
  return {
    ...result,
    recipientId,
    event: {
      version: PERCEPTION_EVENT_VERSION,
      type: event.type,
      eventId: source.eventId,
      modality,
      sourceRevision: state.revision,
      spaceId,
      ...(subjectId !== null && { subjectId }),
      // One who acts from another room takes no part where the thing is.
      actorId: subjectId !== null && spaceOf(actorId) !== spaceId ? null : actorId,
      targetId,
      regionIds,
    },
  } as const;
}

/**
 * The parties to an event that `observerId` can name: one in another room than the event is known
 * only to those who take part in it.
 */
export function partiesKnownTo(
  { entities }: WorldState,
  event: Readonly<{ spaceId: string; actorId: string | null; targetId: string | null }>,
  observerId: string,
): { readonly actorId: string | null; readonly targetId: string | null } {
  const { spaceId, actorId, targetId } = event;
  if (observerId === actorId || observerId === targetId) return { actorId, targetId };
  return {
    actorId: idWithin(entities, actorId, spaceId),
    targetId: idWithin(entities, targetId, spaceId),
  };
}

/** `id` when it is in the room `spaceId`, else null. */
function idWithin(
  entities: WorldState["entities"],
  id: string | null,
  spaceId: string,
): string | null {
  return id !== null && findEntity(entities, id)?.spaceId === spaceId ? id : null;
}

/**
 * Whether what a deed was done to, and what it was given or put back into, were in the room
 * `spaceId` before or after it. Without both in sight, nobody can tell it from an act on one's own.
 */
function deedIsIn(
  states: readonly WorldState[],
  { thingId, intoId }: DoneDeed,
  spaceId: string,
): boolean {
  return [thingId, intoId].every(
    (id) =>
      id === undefined ||
      states.some(({ entities }) => idWithin(entities, outermost(entities, id), spaceId) !== null),
  );
}

export interface UseSource {
  /** A use still triggers sound rules when the listener also saw the tool. */
  readonly visibleUse?: {
    readonly concealedTarget?: true;
    readonly seen: readonly string[];
    readonly handling: NonNullable<PerceivedEvent["handling"]>;
  };
  readonly handling?: PerceivedEvent["handling"];
  readonly witnesses?: readonly string[];
  readonly eventId: string;
  readonly commandId: string;
  readonly targetId: string;
  readonly spaceId: string;
  /** A recorded clash is memorable by either sense. */
  readonly clash?: boolean;
  /** Defaults to "visitor.use". */
  readonly type?:
    | "structure.damaged"
    | "visitor.fastening"
    | "visitor.use"
    | "visitor.media"
    | "visitor.mobility"
    | "visitor.commons";
  /** Defaults to "sound". */
  readonly modality?: "sound" | "sight";
}

/** An episode, with what its owner could tell of each deed it is about. */
export interface PerceivedEpisode extends RecordedPerception {
  readonly deeds?: readonly ObservedDeed[];
}

/** A shared load sounds in the room. Only an independent view can identify the bearers. */
function liftAudience(
  state: WorldState,
  event: { readonly spaceId: string; readonly modality: string },
  policy: WorldPerceptionPolicy,
  resolved: readonly AudienceReason[],
) {
  const map = policy.liftMap;
  const { spaceId } = event;
  const uses = (id: string, sense: "sight" | "hearing", room = spaceId) => {
    const body = findEntity(state.entities, id);
    return body?.spaceId === room && (!map || residentUses(map, body, sense));
  };
  const by = (modality: "sight" | "sound") => {
    if (modality === event.modality) return resolved;
    const other = resolveDelivery(
      { ...event, modality },
      state,
      policy.policy,
      roomAcoustics(policy, spaceId, state),
    );
    return other.ok ? other.value.reasons : [];
  };
  const dark = map && visitorDark(map, spaceId, state, sensesOf(visitorsOf(state), undefined));
  const audience = new Map<string, AudienceReason>();
  if (!dark)
    for (const reason of by("sight"))
      if (reason.outcome === "included" && uses(reason.observerId, "sight"))
        audience.set(reason.observerId, reason);
  for (const reason of by("sound")) {
    const { observerId, heardIn } = reason;
    if (reason.outcome !== "included" || !uses(observerId, "hearing", heardIn)) continue;
    if (!audience.has(observerId)) {
      audience.set(observerId, { ...reason, heardIn: heardIn ?? spaceId, detailLevel: "reduced" });
    }
  }
  return [...audience.values()];
}

/** Everyone who lifts, carries or sets a thing down together, each as an observer knows them. */
function bearersOf(event: WorldEvent): readonly string[] | undefined {
  switch (event.type) {
    case "lift.raised":
    case "lift.carried":
    case "lift.set-down":
      return event.payload.bearers.map((one) =>
        one.kind === "persona" ? one.personaId : one.objectId,
      );
    default:
      return undefined;
  }
}

/** What the resolver is asked of `source`: a kernel event, or a visitor's recorded act. */
export function perceptionInputOf(
  state: WorldState,
  source: PerceptionSourceEvent | UseSource,
  policy: WorldPerceptionPolicy,
) {
  if ("kernelEvent" in source) return worldPerceptionInput(state, source, policy);
  return {
    shelterVisit: undefined,
    recipientId: undefined,
    event: {
      version: PERCEPTION_EVENT_VERSION,
      type: source.type ?? "visitor.use",
      eventId: source.eventId,
      modality: source.modality ?? "sound",
      sourceRevision: state.revision,
      spaceId: source.spaceId,
      actorId: null,
      targetId: source.targetId,
      regionIds: [],
    },
  } as const;
}

export function fullerObservations<P extends RecordedPerception, E extends RecordedPerception>(
  sides: readonly { perceptions: P[]; episodes: E[] }[],
) {
  // Whoever could tell it from both rooms knows it as the one they told it better from.
  const fuller = new Map<string, { side: (typeof sides)[number]; clarity: number }>();
  for (const side of sides) {
    for (const { draft } of side.perceptions) {
      const clarity = ["none", "reduced", "full"].indexOf(
        decodePerceptionRecorded(draft.payload).detailLevel,
      );
      if (clarity > (fuller.get(draft.actorId)?.clarity ?? -1))
        fuller.set(draft.actorId, { side, clarity });
    }
  }
  const kept = <Record extends RecordedPerception>(
    of: (side: (typeof sides)[number]) => readonly Record[],
  ) =>
    sides
      .flatMap((side) => of(side).filter(({ draft }) => fuller.get(draft.actorId)?.side === side))
      .sort((a, b) => compareText(a.draft.actorId, b.draft.actorId));
  return {
    perceptions: kept(({ perceptions }) => perceptions),
    episodes: kept(({ episodes }) => episodes),
  };
}

/**
 * One event's perceptions, in observer order, and the episodes they form, in the same order,
 * resolved against `state`, the state after the event. `done` is the deeds the event did, if any,
 * and `before` the state a kernel event met. Internal to the cognition folds.
 */
export function perceiveWorldEvent(
  state: WorldState,
  source: PerceptionSourceEvent | UseSource,
  policy: WorldPerceptionPolicy,
  declared: Pick<ReadonlySet<string>, "has">,
  done: readonly DoneDeed[] = [],
  before?: WorldState,
) {
  const observed = eventObservations(state, source, policy, declared, done, before);
  if (before && before.waySupport !== state.waySupport && "kernelEvent" in source)
    addWayNotices(
      before,
      state,
      { ...source, type: source.kernelEvent.type },
      policy,
      observed.perceptions,
      observed.episodes,
    );
  if (before && "kernelEvent" in source)
    addMarksInNewLight(
      before,
      state,
      { ...source, type: source.kernelEvent.type },
      policy,
      observed.perceptions,
      observed.episodes,
    );
  if (before && before.deliveries !== state.deliveries && "kernelEvent" in source) {
    const { kernelEvent: event } = source;
    addDeliveryNotices(
      before,
      state,
      { ...source, type: event.type },
      event.type === "delivery.acted" && event.payload.action === "delivery-release",
      policy,
      observed.perceptions,
      observed.episodes,
    );
  }
  return observed;
}

/** The agreement audience travels with the debt. A gift can already have its own episode. */
export function addDeliveryNotices(
  before: WorldState,
  state: WorldState,
  source: { eventId: string; commandId: string; type: string },
  release: boolean,
  policy: WorldPerceptionPolicy,
  perceptions: RecordedPerception[],
  episodes: PerceivedEpisode[],
) {
  const changes = deliveryChanges(before, state, release);
  if (!changes.length) return;
  const declared = declaredActors(policy);
  const episodeByActor = new Map<string, number>(episodes.map((e, i) => [e.draft.actorId, i]));
  const perceptionByActor = new Map<string, number>(
    perceptions.map((e, i) => [e.draft.actorId, i]),
  );
  const person = (who: Holder) => (who.kind === "persona" ? who.personaId : who.objectId);
  for (const { delivery, outcome } of changes) {
    const { debtor, creditor, give } = delivery;
    const audience = new Set(delivery.witnesses);
    for (const party of [debtor, creditor])
      if (party.kind === "character") audience.add(party.objectId);
    const at = cognitionTime(state.simulationTime);
    const confidence = (policy.deeds ?? DEFAULT_DEED_POLICY).confidence.heard;
    const deed: ObservedDeed = {
      deedId: deedIdOf(state.worldId, source.eventId, `delivery:${delivery.deliveryId}`),
      kind: outcome,
      confidence,
      deed: {
        at,
        atRevision: Number(state.revision),
        since: at,
        source: "heard",
        thingId: "objectId" in give ? give.objectId : give.kind,
        ownerId: person(outcome === "released" ? debtor : creditor),
        doer: {
          personId: person(outcome === "released" ? creditor : debtor),
          confidence,
          source: "heard",
          since: at,
        },
      },
    };
    for (const observerId of audience) {
      const actor = findEntity(state.entities, observerId);
      if (!actor || !entityIsActive(actor) || !declared.has(observerId)) continue;
      const index = episodeByActor.get(observerId) ?? -1;
      const existing = episodes[index];
      if (existing) {
        episodes[index] = { ...existing, deeds: [...(existing.deeds ?? []), deed] };
        continue;
      }
      const prior = perceptionByActor.get(observerId) ?? -1;
      let draft = perceptions[prior]?.draft;
      if (!draft || draft.payload.detailLevel === "none") {
        draft = perceptionDraft({
          source: { ...source, simulationTime: state.simulationTime },
          reason: { observerId, code: "direct-target", detailLevel: "full" },
          resolverVersion: "delivery@1",
          modality: "sound",
          revision: state.revision,
          policyVersion: policy.policyVersion,
          perceived: { spaceId: actor.spaceId, regionIds: [], actorId: null, targetId: null },
        });
        const record = { commandId: source.commandId, draft };
        if (prior < 0) {
          perceptionByActor.set(observerId, perceptions.length);
          perceptions.push(record);
        } else perceptions[prior] = record;
      }
      const episode = formEpisode(draft) ?? formDeedEpisode(draft);
      if (episode) {
        episodeByActor.set(observerId, episodes.length);
        episodes.push({ commandId: source.commandId, draft: episode, deeds: [deed] });
      }
    }
  }
}

function eventObservations(
  state: WorldState,
  source: PerceptionSourceEvent | UseSource,
  policy: WorldPerceptionPolicy,
  declared: Pick<ReadonlySet<string>, "has">,
  done: readonly DoneDeed[] = [],
  before?: WorldState,
): {
  readonly perceptions: RecordedPerception[];
  readonly episodes: PerceivedEpisode[];
  readonly shelterVisit?: { readonly actorId: string; readonly shelterId: string };
} {
  const ordinary = ordinaryObservations(state, source, policy, declared, done, before);
  const lapsed = "kernelEvent" in source ? source.kernelEvent : undefined;
  if (
    lapsed?.type === "resident.stepped" ||
    lapsed?.type === "resident.dropped" ||
    lapsed?.type === "resident.took"
  ) {
    const { damage, actorId } = lapsed.payload;
    const personal = damage?.harm?.changes.flatMap(({ target, recognizedActor, kind, spaceId }) => {
      if (
        !recognizedActor ||
        !("objectId" in target) ||
        (kind !== "blow" && kind !== "fall" && kind !== "collapse")
      )
        return [];
      const observerId = target.objectId;
      return [
        perceiveRecordedSpeech(
          state,
          {
            type: lapsed.type,
            commandId: source.commandId,
            eventId: source.eventId,
            actorId,
            spaceId,
            targetId: observerId,
            injury: kind,
            observers: [{ observerId, reasonCode: "direct-target", modality: "sight" }],
          },
          policy,
        ),
      ];
    });
    if (personal?.length) {
      // Preserve the ordinary handling observations of everyone else.
      return fullerObservations([...personal, ordinary]);
    }
  }
  return ordinary;
}

function ordinaryObservations(
  state: WorldState,
  source: PerceptionSourceEvent | UseSource,
  policy: WorldPerceptionPolicy,
  declared: Pick<ReadonlySet<string>, "has">,
  done: readonly DoneDeed[] = [],
  before?: WorldState,
): {
  readonly perceptions: RecordedPerception[];
  readonly episodes: PerceivedEpisode[];
  readonly shelterVisit?: { readonly actorId: string; readonly shelterId: string };
} {
  const perceptions: RecordedPerception[] = [];
  const formed: PerceivedEpisode[] = [];
  const lapsed = "kernelEvent" in source ? source.kernelEvent : undefined;
  if (lapsed?.type === "structure.damaged") {
    const { change, notice } = lapsed.payload;
    if (!change || !notice) return { perceptions, episodes: formed };
    const prior = decodeCanonicalNode(notice.prior) as WorldEntity;
    const sides = [];
    const observe = (at: WorldState, spaceId: string, lit: boolean) =>
      (lit ? (["sight", "sound"] as const) : (["sound"] as const)).map((modality) =>
        perceiveWorldEvent(
          at,
          {
            eventId: source.eventId,
            commandId: source.commandId,
            type: "structure.damaged",
            targetId: change.objectId,
            spaceId,
            modality,
          },
          policy,
          declared,
        ),
      );
    if (change.to === "fallen") sides.push(...observe(state, change.spaceId, notice.lit));
    if (change.to !== "fallen" || notice.origin !== change.spaceId)
      sides.push(
        ...observe(
          { ...state, entities: withEntities(state.entities, [[prior.objectId, prior]]) },
          notice.origin,
          notice.originLit,
        ),
      );
    return fullerObservations(sides);
  }
  if (lapsed?.type === "elements.changed") {
    return perceiveElements(
      state,
      {
        eventId: source.eventId,
        commandId: source.commandId,
        type: lapsed.type,
        contact: lapsed.payload.changes,
      },
      policy,
      declared,
    );
  }
  if (lapsed?.type === "lift.carried" && before !== undefined) {
    // What several carry out is seen from the room it leaves too, as the same act: where all stood
    // before it, at the revision it produced.
    const sides = [state, { ...before, revision: state.revision }].map((at) =>
      perceiveWorldEvent(at, source, policy, declared),
    );
    return fullerObservations(sides);
  }
  if (lapsed?.type === "claim.lapsed" && lapsed.payload.place === "space") {
    // A lapsed room is no object: whoever is in it with full sight of its origin perceives it.
    const { spaceId } = lapsed.payload;
    const observers = [
      ...resolveVisitorSpeechAudience(state, spaceId, "claim", "sight", policy.policy),
    ].map((observerId) => ({
      observerId,
      modality: "sight" as const,
      reasonCode: "space-contents" as const,
    }));
    return perceiveRecordedSpeech(
      state,
      {
        type: lapsed.type,
        eventId: source.eventId,
        commandId: source.commandId,
        spaceId,
        observers,
      },
      policy,
    );
  }
  if (
    lapsed?.type === "wellbeing.integrated" &&
    lapsed.payload.dangerWarning &&
    lapsed.payload.danger
  ) {
    const { objectId: observerId, danger, dangerWarning } = lapsed.payload;
    if (!declared.has(observerId)) return { perceptions: [], episodes: [] };
    const draft = perceptionDraft({
      source: { eventId: source.eventId, type: lapsed.type, simulationTime: lapsed.simulationTime },
      reason: { observerId, code: "direct-target", detailLevel: "full" },
      modality: "system",
      resolverVersion: "place-danger@1",
      revision: state.revision,
      policyVersion: policy.policyVersion,
      perceived: {
        spaceId: danger.spaceId,
        regionIds: [],
        actorId: null,
        targetId: null,
        dangerWarning,
      },
    });
    return { perceptions: [{ commandId: source.commandId, draft }], episodes: [] };
  }
  if (lapsed?.type === "trade.lapsed") {
    // Nothing is seen of it: each resident who was party to the offer is told, wherever they are.
    const { from, to } = lapsed.payload;
    const told = [from, to].flatMap((one) => {
      const body = one.kind === "character" && findEntity(state.entities, one.objectId);
      if (!body || !entityIsActive(body)) return [];
      const observer = {
        observerId: body.objectId,
        modality: "sound",
        reasonCode: "direct-target",
      } as const;
      const { type } = lapsed;
      const { eventId, commandId } = source;
      const { spaceId } = body;
      const at = { type, eventId, commandId, spaceId, observers: [observer] };
      return [{ id: body.objectId, ...perceiveRecordedSpeech(state, at, policy) }];
    });
    told.sort((left, right) => compareText(left.id, right.id));
    return {
      perceptions: told.flatMap(({ perceptions: heard }) => heard),
      episodes: told.flatMap(({ episodes }) => episodes),
    };
  }
  const input = perceptionInputOf(state, source, policy);
  const bearers = "kernelEvent" in source ? bearersOf(source.kernelEvent) : undefined;
  const [first] = done;
  const { shelterVisit } = input;
  const result = {
    perceptions,
    episodes: formed,
    ...(shelterVisit === undefined ? {} : { shelterVisit }),
  };
  if (!("event" in input)) return result;
  const { event, recipientId } = input;
  const { modality, spaceId, regionIds, actorId, targetId } = event;
  if (lapsed?.type === "way.released" && !lapsed.payload.lit) return result;
  // A forced exit has no object to locate. Resolve it at the visitor's position.
  const door =
    event.type === "visitor.fastening" && first?.kind === "forced" && first.thingId === undefined;
  const outcome = resolveDelivery(event, state, policy.policy, {
    ...roomAcoustics(policy, spaceId, state),
    ...(door && targetId && { anchor: { observerId: targetId, spaceId } }),
  });
  if (!outcome.ok) return result;
  const { resolverVersion } = outcome.value;
  // The target can be in full view even if its visitor, at the room origin, is not.
  const recognised =
    first &&
    modality === "sight" &&
    (!("kernelEvent" in source) ||
      (lapsed?.type === "lift.set-down" && lapsed.payload.by.kind === "persona")) &&
    !state.entities.some((one) => one.objectId === first.doerId)
      ? visitorSight(state, spaceId, first.doerId, policy.policy)
      : undefined;
  const audience = bearers
    ? liftAudience(state, event, policy, outcome.value.reasons)
    : outcome.value.reasons;
  const reasons = [...audience]
    .filter(
      (reason) =>
        (recipientId === undefined || reason.observerId === recipientId) &&
        declared.has(reason.observerId) &&
        (reason.outcome === "included" || reason.code === "inattentive"),
    )
    .sort((left, right) => compareText(left.observerId, right.observerId));
  // What sounded in the event's room: the thing struck or dropped, or else whoever made the sound.
  const sounded =
    idWithin(state.entities, targetId, spaceId) ?? idWithin(state.entities, actorId, spaceId);
  // The sound of a deed tells nobody what it was done to, nor who did it (`perceivedOfDeed`).
  const knows = ({ observerId, reduction }: AudienceReason) =>
    first === undefined &&
    sounded !== null &&
    reduction === null &&
    policy.knownSounds !== undefined &&
    Object.hasOwn(policy.knownSounds, observerId) &&
    policy.knownSounds[observerId]!.includes(sounded);
  const saleAudience =
    lapsed?.type === "shop.paid" && lapsed.payload.purpose === "sale"
      ? new Set<string>([
          lapsed.payload.actorId,
          ...(lapsed.payload.stallOwnerId ? [] : [lapsed.payload.payeeId]),
          ...(lapsed.payload.witnesses ?? []),
        ])
      : undefined;
  for (const reason of reasons) {
    if (saleAudience && (reason.detailLevel !== "full" || !saleAudience.has(reason.observerId)))
      continue;
    if (lapsed?.type === "way.released") {
      const observer = findEntity(state.entities, reason.observerId);
      if (
        observer?.spaceId !== spaceId ||
        reason.detailLevel !== "full" ||
        lapsed.payload.withoutSight?.includes(reason.observerId)
      )
        continue;
    }
    const sense = reason.heardIn !== undefined ? "sound" : bearers ? "sight" : modality;
    const effect =
      sense === "sound" && first && audibleDeed(first.kind, reason.heardIn !== undefined);
    const bearing =
      effect && reason.heardIn && policy.soundMap
        ? soundBearing(
            visitorSoundComesBy(policy.soundMap, state.commons, reason.heardIn, spaceId, state),
          )
        : undefined;
    // Decision: use the duration of a knock for a single impact.
    const sound = effect && {
      effect,
      lengthMs: 2000,
      distance: reason.heardIn === undefined ? 0 : 1,
      ...(bearing && { bearing }),
    };
    const whole = {
      spaceId,
      regionIds,
      ...partiesKnownTo(state, event, reason.observerId),
      // A tool sounding on an undiscovered object must not put its id into the listener’s episode.
      ...("visibleUse" in source &&
        source.visibleUse?.concealedTarget &&
        !source.visibleUse.seen.includes(reason.observerId) && { targetId: null }),
      ...("visibleUse" in source &&
        source.visibleUse?.seen.includes(reason.observerId) &&
        reason.detailLevel === "full" && { handling: source.visibleUse.handling }),
      ...("handling" in source &&
        source.handling &&
        sense === "sight" && {
          handling: source.witnesses?.includes(reason.observerId)
            ? source.handling
            : {
                ...source.handling,
                name: "someone",
                ...(source.handling.recipient && { recipient: "someone" }),
              },
        }),
      ...(bearers && { actorIds: bearers }),
      ...(lapsed?.type === "way.released" &&
        sense === "sight" && { releasedWays: lapsed.payload.exits }),
    };
    const draft = perceptionDraft({
      source: {
        eventId: source.eventId,
        type: event.type,
        simulationTime:
          "kernelEvent" in source ? source.kernelEvent.simulationTime : state.simulationTime,
      },
      reason,
      modality: sense,
      ...(sound && { sound }),
      resolverVersion,
      revision: state.revision,
      policyVersion: policy.policyVersion,
      perceived:
        reason.heardIn !== undefined
          ? {
              spaceId: reason.heardIn,
              regionIds: [],
              actorId: null,
              targetId: null,
              ...(!bearers && knows(reason) && { recognizedId: sounded! }),
            }
          : first === undefined
            ? whole
            : perceivedOfDeed(whole, first, sense, reason.observerId),
    });
    perceptions.push({ commandId: source.commandId, draft });
    // Whoever takes part knows both sides; a visitor's deed (no `before`) is done where it is seen.
    const partial =
      before !== undefined && reason.observerId !== actorId && reason.observerId !== targetId;
    const deeds = done.flatMap((deed) => {
      if (partial && !deedIsIn([before, state], deed, spaceId)) return [];
      const observed = observeDeed(
        deed,
        state.worldId,
        spaceId,
        decodePerceptionRecorded(draft.payload),
        policy.deeds ?? DEFAULT_DEED_POLICY,
        recognised
          ? recognised.get(reason.observerId) === "full"
          : !partial || idWithin(state.entities, deed.doerId, spaceId) !== null,
        recognised?.get(reason.observerId) === "reduced",
      );
      if (!observed) return [];
      if (!deed.housemates || !observed.deed.ownerId) return [observed];
      return [
        observed,
        ...deed.housemates.map((ownerId) => ({
          ...observed,
          deedId: deedIdOf(state.worldId, source.eventId, ownerId),
          deed: { ...observed.deed, ownerId },
        })),
      ];
    });
    if (
      "kernelEvent" in source &&
      source.kernelEvent.type === "character.arrived" &&
      source.kernelEvent.payload.objectId === reason.observerId &&
      sense === "sight" &&
      reason.detailLevel === "full" &&
      policy.deeds
    ) {
      deeds.push(
        ...readMarks(
          state,
          before,
          source.kernelEvent.payload,
          policy.policy,
          policy.deeds,
          cognitionTime(state.simulationTime),
        ),
      );
    }
    const episode =
      "clash" in source && source.clash
        ? formClashEpisode(draft)
        : (formEpisode(draft) ?? (deeds.length > 0 ? formDeedEpisode(draft) : undefined));
    if (episode !== undefined)
      formed.push({
        commandId: source.commandId,
        draft: episode,
        ...(deeds.length === 0 ? {} : { deeds }),
      });
  }
  return result;
}

/** A material contact or the world's next exposure, under the actual journal event id. */
// package-export
export function perceiveElements(
  state: WorldState,
  source: {
    readonly type: string;
    readonly eventId: string;
    readonly commandId: string;
    readonly contact: string | readonly ElementChange[];
    readonly work?: {
      readonly seen: readonly string[];
      readonly handling: NonNullable<PerceivedEvent["handling"]>;
    };
  },
  policy: WorldPerceptionPolicy,
  declared: Pick<ReadonlySet<string>, "has"> = declaredActors(policy),
) {
  const perceptions: RecordedPerception[] = [];
  const formed: RecordedPerception[] = [];
  const impressions = elementImpressions(state, policy, source.contact);
  for (const observerId of [...impressions.keys()].sort(compareText)) {
    if (!declared.has(observerId)) continue;
    const { spaceId, reasonCode, modality, detailLevel, cues, waterLevels } =
      impressions.get(observerId)!;
    const draft = perceptionDraft({
      source: {
        eventId: source.eventId,
        type: source.type,
        simulationTime: state.simulationTime,
      },
      reason: { observerId, code: reasonCode, detailLevel },
      modality,
      resolverVersion: RESOLVER_VERSION,
      revision: state.revision,
      policyVersion: policy.policyVersion,
      perceived: {
        spaceId,
        regionIds: [],
        actorId: null,
        targetId: null,
        ...(modality === "sight" &&
          source.work?.seen.includes(observerId) && { handling: source.work.handling }),
        elementCues: cues,
        waterLevels,
      },
    });
    perceptions.push({ commandId: source.commandId, draft });
    const episode = formEpisode(draft);
    if (episode) formed.push({ commandId: source.commandId, draft: episode });
  }
  return { perceptions, episodes: formed };
}

/** One observer of a visitor's words or sound, with how it took them in and why it was there. */
// package-export
export interface SpeechObserver {
  readonly recipientUnseen?: boolean;
  readonly reducedSight?: boolean;
  readonly standingSound?: string;
  readonly sound?: PerceivedEvent["sound"];
  readonly observerId: string;
  readonly modality: "sound" | "sight";
  readonly reasonCode: AudienceInclusionReason;
  /** The room it stood in when it heard the sound only faintly; absent for a full perception. */
  readonly faintlyIn?: string;
}

// package-export
export interface SpeechSource {
  readonly planNews?: { readonly speakerId: string; readonly plan: PlanClaim };
  readonly handling?: PerceivedEvent["handling"];
  readonly passage?: PerceivedEvent["passage"];
  readonly lightActor?: PerceivedEvent["lightActor"];
  readonly lightAction?: PerceivedEvent["lightAction"];
  readonly injury?: PerceivedEvent["injury"];
  readonly actorId?: string;
  readonly failedTry?: true;
  /** Defaults to the visitor's speech event; a sound and a game's ending have their own. */
  readonly type?: string;
  readonly eventId: string;
  readonly commandId: string;
  readonly spaceId: string;
  /** The thing it was done to, for an act its observers saw done to one. */
  readonly targetId?: string;
  readonly observers: readonly SpeechObserver[];
}

const VISITOR_SPEECH_RESOLVER_VERSION = "visitor-speech@1";

/**
 * The perceptions of a visitor's recorded words or sound by its recorded observers that `policy`
 * declares, in observer order, and the episodes they form, at `state`'s time. No resolver runs: the
 * journal already holds who perceived them, and how clearly.
 */
export function perceiveRecordedSpeech(
  state: WorldState,
  source: SpeechSource,
  policy: WorldPerceptionPolicy,
): { readonly perceptions: RecordedPerception[]; readonly episodes: RecordedPerception[] } {
  const declared = declaredActors(policy);
  const perceptions: RecordedPerception[] = [];
  const episodes: RecordedPerception[] = [];
  const observers = source.observers
    .filter(({ observerId }) => declared.has(observerId))
    .sort((left, right) => compareText(left.observerId, right.observerId));
  const { type = VISITOR_SPEECH_EVENT_TYPE } = source;
  for (const {
    observerId,
    modality,
    reasonCode,
    faintlyIn,
    reducedSight,
    recipientUnseen,
    sound,
    standingSound,
  } of observers) {
    const draft = perceptionDraft({
      source: {
        eventId: source.eventId,
        type,
        simulationTime: state.simulationTime,
      },
      reason: {
        observerId,
        code: reasonCode,
        // A hidden exchange heard without sight gives only the gesture.
        detailLevel:
          faintlyIn === undefined && !reducedSight && !(modality === "sound" && source.handling)
            ? "full"
            : "reduced",
      },
      modality,
      ...(standingSound && { standingSound }),
      ...(sound && { sound }),
      resolverVersion:
        type === "visitor.care"
          ? "visitor-fall@1"
          : source.injury
            ? "visitor.injury@1"
            : source.failedTry
              ? "visitor.failed-try@1"
              : type === VISITOR_SPEECH_EVENT_TYPE
                ? VISITOR_SPEECH_RESOLVER_VERSION
                : `${type}@1`,
      revision: state.revision,
      policyVersion: policy.policyVersion,
      perceived: {
        spaceId: faintlyIn ?? source.spaceId,
        regionIds: [],
        actorId: source.actorId ?? null,
        handling:
          recipientUnseen && source.handling
            ? { ...source.handling, recipient: "someone" }
            : source.handling,
        passage: source.passage,
        lightAction: source.lightAction,
        injury: source.injury,
        lightActor: source.lightActor,
        targetId: source.targetId ?? null,
      },
    });
    perceptions.push({ commandId: source.commandId, draft });
    const episode = formEpisode(draft);
    if (episode !== undefined) episodes.push({ commandId: source.commandId, draft: episode });
  }
  return { perceptions, episodes };
}

/**
 * The target the arriving actor experienced: a failed visit to its empty food holder or a rainy
 * visit inside the protective cover of the shelter it sought. Unrelated arrivals have no target.
 */
function observedArrivalTarget(
  state: WorldState,
  actorId: string | null,
): { readonly kind: "shelter" | "empty-food"; readonly objectId: string } | null {
  const actor = actorId === null ? undefined : findEntity(state.entities, actorId);
  const action = actor?.selectedAction;
  if (actor === undefined || action?.targetObjectId === undefined) return null;
  if (action.kind === "seek-shelter" && state.weather.rainIntensity > 0) {
    const shelter = findEntity(state.entities, action.targetObjectId);
    return shelter !== undefined &&
      (shelter.shelter?.rainProtection ?? 0) > 0 &&
      shelterMatches(actor, shelter) &&
      actor.movement?.segment.waypoints.some(
        (position) => !shelterMatches(actor, shelter, position),
      )
      ? { kind: "shelter", objectId: shelter.objectId }
      : null;
  }
  if (action.kind !== "seek-food") return null;
  const holder = findEntity(state.entities, action.targetObjectId);
  return holder !== undefined &&
    entityIsActive(holder) &&
    holder.resource?.kind === "food" &&
    holder.resource.quantity <= 0 &&
    holder.spaceId === actor.spaceId &&
    holder.pose.frameId === actor.pose.frameId &&
    holder.pose.frameVersion === actor.pose.frameVersion &&
    sameCoordinates(holder.pose.coordinates, actor.pose.coordinates)
    ? { kind: "empty-food", objectId: holder.objectId }
    : null;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Deterministic key of the actor-private perception of one journal event. */
// package-export
export function perceptionIdOf(sourceEventId: string, observerId: string): string {
  return `perception:${sha256Hex(canonicalBytes([sourceEventId, observerId]))}`;
}

/** Numeric cognition fields stop at the safe integer boundary. Draft envelopes retain exact time. */
// package-export
export function cognitionTime(time: bigint): number {
  return time > Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : Number(time);
}

/** Compare only accepted commitments. A crossing can consume several in one journal event. */
export function addWayNotices(
  before: WorldState,
  state: WorldState,
  source: { eventId: string; commandId: string; type: string },
  policy: WorldPerceptionPolicy,
  perceptions: RecordedPerception[],
  episodes: RecordedPerception[],
) {
  const declared = declaredActors(policy);
  const notices = new Map<
    string,
    { spaceId: string; changes: NonNullable<PerceivedEvent["wayHelp"]>[number][] }
  >();
  function changed(
    from: readonly WaySupport[] = [],
    to: readonly WaySupport[] = [],
    status: "helping" | "ended",
  ) {
    // The reducers retain the same objects for agreements that survive the act.
    const remaining = new Set(to);
    for (const one of from) {
      if (!one.agreed || one.helper.kind !== "character" || remaining.has(one)) continue;
      const id = one.helper.objectId;
      const actor = findEntity(state.entities, id);
      if (!actor || !entityIsActive(actor) || !declared.has(id)) continue;
      const notice = notices.get(id) ?? { spaceId: one.spaceId, changes: [] };
      notice.changes.push({
        exit: one.exit,
        help: one.help,
        beneficiary: one.forCharacterId ?? one.by,
        state: status,
      });
      notices.set(id, notice);
    }
  }
  changed(before.waySupport, state.waySupport, "ended");
  changed(state.waySupport, before.waySupport, "helping");
  for (const [id, { spaceId, changes }] of notices) {
    const mine = (one: RecordedPerception) => one.draft.actorId === id;
    const index = perceptions.findIndex(mine);
    const draft = wayDraft(state, policy, source, id, spaceId, changes, perceptions[index]?.draft);
    if (index < 0) perceptions.push({ commandId: source.commandId, draft });
    else perceptions[index] = { ...perceptions[index]!, draft };
    // Re-score the complete perception, including the helper's participation.
    const episode = formEpisode(draft);
    if (!episode) continue;
    const prior = episodes.findIndex(mine);
    if (prior < 0) episodes.push({ commandId: source.commandId, draft: episode });
    else episodes[prior] = { ...episodes[prior]!, draft: episode };
  }
  if (notices.size) {
    const order = (a: RecordedPerception, b: RecordedPerception) =>
      compareText(a.draft.actorId, b.draft.actorId);
    perceptions.sort(order);
    episodes.sort(order);
  }
}

/** What new light shows joins whatever the same event already told each observer. */
export function addMarksInNewLight(
  before: WorldState,
  state: WorldState,
  source: { eventId: string; commandId: string; type: string },
  policy: WorldPerceptionPolicy,
  perceptions: RecordedPerception[],
  episodes: PerceivedEpisode[],
) {
  const declared = declaredActors(policy);
  const { commandId } = source;
  for (const { observerId, spaceId, deeds } of marksInNewLight(
    before,
    state,
    policy,
    cognitionTime(state.simulationTime),
  )) {
    if (!declared.has(observerId)) continue;
    const mine = (one: RecordedPerception) => one.draft.actorId === observerId;
    let draft = perceptions.find(mine)?.draft;
    if (!draft) {
      draft = perceptionDraft({
        source: { ...source, simulationTime: state.simulationTime },
        reason: { observerId, code: "space-contents", detailLevel: "full" },
        modality: "sight",
        resolverVersion: "force-marks@1",
        revision: state.revision,
        policyVersion: policy.policyVersion,
        perceived: { spaceId, regionIds: [], actorId: null, targetId: null },
      });
      perceptions.push({ commandId, draft });
    }
    const index = episodes.findIndex(mine);
    const prior = episodes[index];
    if (prior) episodes[index] = { ...prior, deeds: [...(prior.deeds ?? []), ...deeds] };
    else {
      const episode = formEpisode(draft) ?? formDeedEpisode(draft);
      if (episode) episodes.push({ commandId, draft: episode, deeds });
    }
  }
}

/** A helper feels its own commitment. A simultaneous crossing may already have a perception. */
function wayDraft(
  state: WorldState,
  policy: WorldPerceptionPolicy,
  source: { eventId: string; type: string },
  observerId: string,
  spaceId: string,
  wayHelp: NonNullable<PerceivedEvent["wayHelp"]>,
  existing?: CognitiveEventDraft,
) {
  if (existing) {
    const prior = decodePerceptionRecorded(existing.payload);
    if (prior.detailLevel === "full") {
      const payload = { ...existing.payload, perceived: { ...prior.perceived, wayHelp } };
      return { ...existing, payload, payloadHash: `sha256:${sha256Hex(canonicalBytes(payload))}` };
    }
  }
  return perceptionDraft({
    source: { ...source, simulationTime: state.simulationTime },
    reason: { observerId, code: "direct-target", detailLevel: "full" },
    modality: "touch",
    resolverVersion: "way-help@1",
    revision: state.revision,
    policyVersion: policy.policyVersion,
    perceived: { spaceId, regionIds: [], actorId: null, targetId: null, wayHelp },
  });
}

function perceptionDraft(input: {
  readonly standingSound?: string;
  readonly sound?: PerceivedEvent["sound"];
  readonly source: {
    readonly eventId: string;
    readonly type: string;
    readonly simulationTime: bigint;
  };
  readonly reason: Pick<AudienceReason, "observerId" | "detailLevel"> & { readonly code: string };
  readonly modality: string;
  readonly resolverVersion: string;
  readonly revision: bigint;
  readonly policyVersion: string;
  readonly perceived: {
    readonly spaceId: string;
    readonly regionIds: readonly string[];
    readonly actorId: string | null;
    readonly actorIds?: readonly string[];
    readonly targetId: string | null;
    readonly handling?: PerceivedEvent["handling"];
    readonly passage?: PerceivedEvent["passage"];
    readonly lightActor?: PerceivedEvent["lightActor"];
    readonly lightAction?: PerceivedEvent["lightAction"];
    readonly injury?: PerceivedEvent["injury"];
    readonly releasedWays?: PerceivedEvent["releasedWays"];
    readonly dangerWarning?: string;
    readonly wayHelp?: PerceivedEvent["wayHelp"];
    readonly waterLevels?: PerceivedEvent["waterLevels"];
    readonly elementCues?: PerceivedEvent["elementCues"];
    readonly recognizedId?: string;
  };
}): CognitiveEventDraft {
  const { source, reason, perceived } = input;
  const observerId = reason.observerId;
  const revision = Number(input.revision);
  const perceptionId = perceptionIdOf(source.eventId, observerId);
  const seen: PerceivedEvent | undefined =
    reason.detailLevel === "none"
      ? undefined
      : {
          simulationTime: cognitionTime(source.simulationTime),
          spaceId: perceived.spaceId,
          ...(perceived.dangerWarning && { dangerWarning: perceived.dangerWarning }),
          ...(reason.detailLevel === "full" && perceived.injury && { injury: perceived.injury }),
          ...(reason.detailLevel === "full" &&
            perceived.lightAction && {
              lightAction: perceived.lightAction,
              ...(perceived.lightActor && { lightActor: perceived.lightActor }),
            }),
          ...(reason.detailLevel === "full" &&
            perceived.releasedWays && { releasedWays: perceived.releasedWays }),
          ...(perceived.handling && {
            handling:
              reason.detailLevel === "full" ? perceived.handling : { act: perceived.handling.act },
          }),
          ...(reason.detailLevel === "full" && perceived.passage && { passage: perceived.passage }),
          ...(perceived.wayHelp && { wayHelp: perceived.wayHelp }),
          ...(input.standingSound && { standingSound: input.standingSound }),
          ...(input.sound && { sound: input.sound }),
          regionIds: perceived.regionIds,
          ...(reason.detailLevel === "full" &&
            perceived.waterLevels?.length && { waterLevels: perceived.waterLevels }),
          ...(reason.detailLevel === "full" &&
            perceived.elementCues && { elementCues: perceived.elementCues }),
          ...(reason.detailLevel === "full" && perceived.actorId !== null
            ? { actorId: perceived.actorId }
            : {}),
          ...(reason.detailLevel === "full" && perceived.actorIds !== undefined
            ? { actorIds: perceived.actorIds }
            : {}),
          ...(reason.detailLevel === "full" && perceived.targetId !== null
            ? { targetId: perceived.targetId }
            : {}),
          ...(reason.detailLevel === "reduced" && perceived.recognizedId !== undefined
            ? { recognizedId: perceived.recognizedId }
            : {}),
        };
  const payload: PerceptionRecordedPayload = {
    perceptionId,
    provenance: {
      ownerActorId: observerId,
      sources: [{ kind: "event", id: source.eventId, revision }],
      acquisition: "direct-perception",
      epistemic: "direct",
      policyVersion: input.policyVersion,
      modelVersion: "none",
    },
    sourceEventId: source.eventId,
    sourceEventType: source.type,
    sourceRevision: revision,
    reasonCode: reason.code,
    detailLevel: reason.detailLevel,
    modality: input.modality as PerceptionRecordedPayload["modality"],
    resolverVersion: input.resolverVersion,
    ...(seen === undefined ? {} : { perceived: seen }),
  };
  return {
    schemaVersion: PERCEPTION_RECORDED_SCHEMA_VERSION,
    eventId: decodeOpaqueId(perceptionId, "EventId"),
    type: "PerceptionRecorded",
    actorId: observerId,
    simulationTime: source.simulationTime,
    privacyClass: COGNITIVE_PRIVACY_CLASS,
    payloadHash: `sha256:${sha256Hex(canonicalBytes(payload))}`,
    payload: payload as unknown as Readonly<Record<string, unknown>>,
  };
}

/**
 * SHA-256 of the canonical `[eventId, payloadHash]` list. Preserve stream order for perceptions,
 * episodes and beliefs. Place relationship revisions last, ordered by event ID, because their
 * positions relative to other events depend on whether the fold runs by command or replay page.
 */
// package-export
export function cognitionHash(
  events: readonly {
    readonly eventId: string;
    readonly payloadHash: string;
    readonly type?: CognitiveEventDraft["type"];
  }[],
): string {
  const stream = events.filter(({ type }) => type !== "RelationshipRevised");
  const relationships = events
    .filter(({ type }) => type === "RelationshipRevised")
    .sort((left, right) =>
      left.eventId < right.eventId ? -1 : left.eventId > right.eventId ? 1 : 0,
    );
  return `sha256:${sha256Hex(canonicalBytes([...stream, ...relationships].map((event) => [event.eventId, event.payloadHash])))}`;
}
