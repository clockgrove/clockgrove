import {
  AuthorizationRefusedError,
  beforeDamage,
  broughtNeedsLight,
  type CanonicalNode,
  CLOCK_POLICY_CHANGED,
  decodeCanonicalNode,
  decodeTimelineClockPolicy,
  decodeVisitorExamined,
  decodeVisitorMedia,
  decodeVisitorSense,
  decodeVisitorSound,
  decodeVisitorSpeech,
  decodeVisitorTransition,
  type FasteningPayload,
  gameEndingOf,
  installedWorldBehaviorPack,
  type MobilityPayload,
  perceivedWords,
  placeSpeedPercent,
  placeSpeedWords,
  roundNewsOf,
  type StoredEvent,
  VISITOR_BROUGHT,
  VISITOR_COMMONS,
  VISITOR_EXAMINED,
  VISITOR_FASTENING,
  VISITOR_HOLDING,
  VISITOR_MEDIA,
  VISITOR_MOBILITY,
  VISITOR_REFEREE,
  VISITOR_REPLIED,
  VISITOR_SENSE,
  VISITOR_SOUND,
  VISITOR_TRANSITION,
  VISITOR_USE,
  VISITOR_WAIT,
  VISITOR_WITHDRAWN,
  VISITOR_WRITTEN,
  type VisitorUsePayload,
  visitorOf,
  type WithdrawnPayload,
  withBrought,
} from "@clockgrove/application";
import {
  type JournaledSource,
  type PartitionId,
  type PrincipalId,
  type SceneConnectionView,
  type SceneCueKind,
  type ScenePerception,
  type ScenePerceptionGap,
  type SceneSpaceDescription,
  type SpaceId,
  sentenceName,
  type WorldMembershipId,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import { anonymousDoorResolver, doorResolvers } from "@clockgrove/contracts/client";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  assignedStartOf,
  characterHolder,
  clashOf,
  decodeHoldingFact,
  findEntity,
  fixedPoint,
  type GamePerson,
  gameEndingFor,
  gamePhase,
  type Holder,
  handCrossing,
  heldToHeat,
  invitation,
  isCharacter,
  parseHoldFact,
  parseWayFact,
  personaHolder,
  quoteChangesOf,
  samePerson,
  sealedFactOf,
  standsIn,
  toldText,
  visitorActivityFact,
  visitorKey,
  type WorldBehaviorPolicy,
  type WorldState,
} from "@clockgrove/domain";
import {
  burningSpaces,
  CANDIDATE_SOURCES,
  type CarryingFact,
  characterSeat,
  comesIn,
  commonsVisitorMap,
  declaredActors,
  elementImpressions,
  elementOutcomes,
  FACT_SENSES,
  feltByBearer,
  hasFullDetail,
  holdingPiece,
  identifiableItem,
  isBroughtArchetype,
  knownVisitorItem,
  litFrom,
  lookAsVisitor,
  mediaModality,
  nameReading,
  orderReport,
  PERCEIVABLE_EVENT_TYPES,
  type PerceptionAnchor,
  type PerceptionSourceEvent,
  type Possession,
  perceptionPolicyOf,
  placeAfter,
  placeBefore,
  playerDangerWarnings,
  playerMap,
  RESOLVER_VERSION,
  recallFactOf,
  remembersVisitorExit,
  resolveAnchoredPerception,
  resolveVisitorSoundAudience,
  screenedByCover,
  senseSubject,
  sensesOf,
  sha256Hex,
  usesVisitorSenses,
  VISITOR_SOUNDS,
  type VisitorMap,
  type VisitorObserver,
  visitorBodySenses,
  visitorDark,
  visitorInView,
  visitorItem,
  visitorItemById,
  visitorSoundComesBy,
  visitorSoundReach,
  visitorsOf,
  type WorldPerceptionPolicy,
  withAmounts,
} from "@clockgrove/kernel";
import {
  broughtMediaWords,
  type InstalledWorldResources,
  mutedPlayers,
  openedMedia,
  type PostgreSqlClient,
  type PostgreSqlWorldOwnerReader,
  requireAbsentVisitor,
  requireVisitor,
  tornThings,
  visitorBrought,
  visitorBroughtItem,
  visitorHeard,
  withdrawnThings,
} from "@clockgrove/persistence";
import {
  decodeResource,
  describePerception,
  parseVisitorPolicy,
  VISITOR_POLICY_TYPE,
  type VisitorPolicy,
} from "@clockgrove/world-pack-sdk";
import { now } from "./clock.js";
import { withGameWritings } from "./game-carryover.js";
import { OBSERVE_GRANT } from "./inspector.js";
import { MEDIUM_KINDS, OPEN_WITHIN_S } from "./player-media.js";
import { type SceneCueHint, visitorSoundSource } from "./scene-cues.js";
import {
  handlingName,
  personalHarm,
  soundOfUse,
  subjectName,
  visibleDamage,
  visibleNotice,
} from "./scene-damage.js";
import { SCENE_FEED_WINDOW, type SceneFeedRequest, type SceneFeedResult } from "./scene-feed.js";
import {
  askedResident,
  claimedThing,
  contactOf,
  describeFriendAct,
  describeHandling,
  doorChange,
  friendFact,
  giftChanges,
  holdChanges,
  placedThing,
  residentPlacement,
  thingAct,
  unseenDoorTarget,
} from "./scene-friends.js";
import { helpChanges } from "./scene-help.js";
import {
  type LookReplay,
  type ReplayBudget,
  sceneHistory,
  turnOpening,
} from "./scene-perception-history.js";
import { scenePositions } from "./scene-positions.js";
import { sceneSurfaces } from "./scene-surfaces.js";
import { describeTogether, isTogether } from "./scene-together.js";
import { describeTradeLapse, tradeSideWords } from "./scene-trades.js";
import { deliveryNotices } from "./visitor-deliveries.js";
import { describeHearing } from "./visitor-hearing.js";
import { visibleCommons } from "./visitor-look.js";
import { behaviorPolicyOf, secretElementsOf } from "./visitors.js";
import { owesMove, skipRequests, turnKey } from "./waiting-news.js";
import {
  assertWorldCommandContext,
  isWorldWatcher,
  publicVisitor,
  watcherPlace,
} from "./world-commands.js";

export type { SceneFeedStart } from "./scene-perception-history.js";

const windowSize = BigInt(SCENE_FEED_WINDOW);
const speechDescriptions = {
  say: "A visitor speaks.",
  emote: "A visitor gestures.",
  whisper: "A visitor whispers to you.",
};
const mediaCaptions = {
  recording: "A recording plays:",
  photograph: "A photograph shows:",
  film: "A film plays:",
};

/** Someone else's words in a caption: no quote mark of theirs can end the quotation early. */
export const quotation = (words: string) => `“${words.replaceAll("“", "‘").replaceAll("”", "’")}”`;

const gap: ScenePerceptionGap = { protocolVersion: 1, type: "perception_gap" };

// Without a visitor map use the same public labels and archetypes as livingSceneOf.
function sceneLabels(state: WorldState, spaceId: SpaceId): VisitorMap {
  return {
    entrySpaceId: spaceId,
    spaces: [{ id: spaceId, name: spaceId, description: `You are in ${spaceId}.`, exits: [] }],
    entities: state.entities
      .filter((entity) => entity.spaceId === spaceId)
      .map(({ objectId, archetypeId }) => ({
        id: objectId,
        name: objectId,
        description: archetypeId,
      })),
  };
}

export function describeRoom(
  state: WorldState,
  spaceId: SpaceId,
  policy: VisitorPolicy | undefined,
  possessions: readonly Possession[],
  behavior?: WorldBehaviorPolicy,
  visitor?: VisitorObserver,
): SceneSpaceDescription | undefined {
  const room = lookAsVisitor(
    policy ?? sceneLabels(state, spaceId),
    spaceId,
    state,
    possessions,
    visitor ?? "public",
  );
  if (!room.ok) return;
  const surfaces = sceneSurfaces(behavior, state, [], new Set(room.entities.map((e) => e.id)));
  const moving = new Set(
    state.entities.filter((e) => e.movement?.status === "active").map((e) => e.objectId),
  );
  return {
    protocolVersion: 1,
    type: "space_description",
    spaceId,
    name: room.name,
    ...nameReading(room),
    description: room.description,
    exits: room.exits.map((exit) =>
      exit.destinationProper || exit.destinationArticle
        ? exit
        : exit.to === undefined
          ? { name: exit.name }
          : { name: exit.name, to: exit.to },
    ),
    entities: room.entities.map((entity) => {
      const visibleState = moving.has(entity.id) ? ["Moving."] : [];
      for (const zone of surfaces?.zones ?? []) {
        if (zone.host.kind !== "object" || zone.host.objectId !== entity.id) continue;
        for (const channel of zone.channels) visibleState.push(...channel.bands);
        if (zone.marks.length) visibleState.push("Marked.");
      }
      return {
        id: entity.id,
        name: entity.name,
        ...nameReading(entity),
        description: entity.description,
        visibleState,
      };
    }),
  };
}

const captions: Record<SceneCueKind, string> = {
  sound: "You hear a sound.",
  footstep: "You hear footsteps.",
  splash: "You hear a splash.",
  particle: "You see a burst of particles.",
  emote: "You see a gesture.",
  hover_hint: "You notice a hint.",
  animation_transition: "You see movement.",
};

const elementDescriptions = {
  firelight: "Flames cast a flickering light.",
  smoke: "You smell smoke.",
  crackling: "You hear fire crackling.",
  floodwater: "Water covers the ground.",
  splashing: "You hear water splashing.",
};

const perceivable = new Set<string>(PERCEIVABLE_EVENT_TYPES);

export function visitorSpeechAt(
  speech: ReturnType<typeof decodeVisitorSpeech>,
  spaceId: SpaceId,
  listener: {
    principalId: PrincipalId;
    personaId: WorldPersonaId;
    worldMembershipId: WorldMembershipId;
  },
) {
  return (
    speech.spaceId === spaceId &&
    (speech.kind !== "whisper" ||
      (speech.recipientPersonaId === listener.personaId &&
        speech.recipientPrincipalId === listener.principalId &&
        speech.recipientWorldMembershipId === listener.worldMembershipId))
  );
}

/** Whether the listener hears a resident in full from where the resident stands. */
export function hearsResident(
  state: WorldState,
  policy: WorldPerceptionPolicy,
  anchor: PerceptionAnchor,
  actorId: string,
  eventId: string,
) {
  const resident = state.entities.find(({ objectId }) => objectId === actorId);
  return (
    resident !== undefined &&
    hasFullDetail(
      senseSubject(state, policy, anchor, resident, eventId, "sound"),
      anchor.observerId,
    )
  );
}

export function perceivesVisitor(
  state: WorldState,
  policy: WorldPerceptionPolicy,
  anchor: PerceptionAnchor,
  eventId: string,
  modality: "sight" | "sound",
) {
  return hasFullDetail(
    senseSubject(state, policy, anchor, undefined, eventId, modality),
    anchor.observerId,
  );
}

/** Use the same paths and sound policy as a resident listening beyond the room. */
function hearsBeyond(
  state: WorldState,
  map: VisitorMap,
  policy: WorldPerceptionPolicy | undefined,
  anchor: PerceptionAnchor,
  origin: SpaceId,
  maker: WorldPersonaId,
  carries: number | "footsteps",
) {
  const reach = visitorSoundReach(map, state.commons, origin, carries, state);
  const { observerId, spaceId } = anchor;
  return (
    reach.has(spaceId) &&
    (!policy ||
      resolveVisitorSoundAudience(state, origin, maker, reach, policy.policy, {
        observerId,
        spaceId,
      }).some((item) => item.observerId === observerId))
  );
}

// A visitor can share a persona id with another player. Only the full seat identity
// makes this the character's move.
export function residentPlayer(policy: VisitorMap | undefined, who: Partial<GamePerson>) {
  const { personaId, principalId, worldMembershipId } = who;
  if (
    !policy ||
    !personaId ||
    !principalId ||
    !worldMembershipId ||
    !samePerson({ personaId, principalId, worldMembershipId }, characterSeat(personaId))
  )
    return;
  const item = visitorItemById(policy, personaId);
  return item
    ? { id: personaId, name: item.name, ...nameReading(item), kind: "inhabitant" as const }
    : undefined;
}

/**
 * A visitor's sound as a listener at `anchor` hears it: in the room, with who made it and at what
 * when they can see; from another room, only its kind and the way it came by. Undefined unheard.
 */
function describeSound(
  sound: ReturnType<typeof decodeVisitorSound>,
  makerId: WorldPersonaId,
  makerName: string,
  eventId: string,
  {
    state,
    policy,
    anchor,
    listenerId,
    visitors,
    visitor,
    dark,
  }: {
    readonly state: WorldState;
    readonly policy: WorldPerceptionPolicy | undefined;
    readonly anchor: PerceptionAnchor;
    readonly listenerId: WorldPersonaId;
    readonly visitors: VisitorMap | undefined;
    readonly visitor: VisitorObserver | undefined;
    readonly dark: boolean;
  },
) {
  const doing = VISITOR_SOUNDS[sound.kind].doing;
  const { spaceId } = anchor;
  if (sound.spaceId !== spaceId) {
    if (
      !visitors ||
      !hearsBeyond(state, visitors, policy, anchor, sound.spaceId, makerId, sound.carries)
    )
      return undefined;
    const way = visitorSoundComesBy(visitors, state.commons, spaceId, sound.spaceId, state);
    if (sound.forcing) {
      const distance = visitorSoundReach(
        visitors,
        state.commons,
        sound.spaceId,
        sound.carries,
        state,
      ).get(spaceId);
      const what = distance && distance > 1 ? "a distant crash" : "a nearby crash";
      return {
        far: true,
        text: `You hear ${what}${way ? ` from the way “${way}”` : ""}.`,
      } as const;
    }
    return {
      far: true,
      text: `You hear someone ${doing}${way === undefined ? " somewhere near" : `, by the way “${way}”`}.`,
    } as const;
  }
  if (policy && !perceivesVisitor(state, policy, anchor, eventId, "sound")) return undefined;
  if (sound.forcing) return { text: "You hear a crash here." } as const;
  if (dark || (policy && !perceivesVisitor(state, policy, anchor, eventId, "sight")))
    return { text: `You hear someone ${doing} here.` } as const;
  const { at } = sound;
  const shown = (id: string) => {
    const item = visitors?.entities.find((entity) => entity.id === id);
    const seen = visitors && item && visitorItem(visitors, visitor, item, true);
    return seen && handlingName(seen);
  };
  const target =
    at?.kind === "persona"
      ? at.personaId === listenerId
        ? "you"
        : publicVisitor(state, at.personaId).name
      : at?.kind === "exit"
        ? `the way “${at.exit}”`
        : at && shown(at.kind === "thing" ? at.objectId : at.characterId);
  return {
    maker: makerId,
    text: `${makerName} is ${doing}${target ? ` toward ${target}` : ""}.`,
  } as const;
}

/** The categories of a perception of pieces held unseen: what anyone there perceives, or one alone. */
const HOLDING = "holding";
export const HOLDING_ALONE = "holding-alone";
/** The category of a sealed round that waits for its reader, which is their turn. */
const ROUND_TURN = "turn";
const ROUND = "round";

export function gameNotice(ending: NonNullable<ReturnType<typeof gameEndingFor>>) {
  const result =
    ending.result === "win"
      ? "You won."
      : ending.result === "loss"
        ? "You lost."
        : "You neither won nor lost.";
  return `${ending.says} ${result}`;
}
/** What came of the reader's own orders. A guest reads its category without the mark: `round`. */
export const ROUND_ALONE = "round-alone";
export const DELIVERY = "delivery";

/** What a game or the clock tells a player, which nobody's act explains. */
const notices = new Set([ROUND_TURN, "game", ROUND, ROUND_ALONE, DELIVERY, "skip"]);
export const isNotice = (category: string) => notices.has(category);

/** A warning felt by one body alone. */
export const DANGER = "danger";
export const HARM_RESOLVER = "visitor-harm@1";

/** The scene protocol's limit on a caption, in UTF-16 units. */
const CAPTION_LIMIT = 4096;

/** Keep a caption within the scene limit without splitting a surrogate pair. */
const clipped = (text: string): string =>
  text.length <= CAPTION_LIMIT
    ? text
    : `${text.slice(0, CAPTION_LIMIT - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;

/** What a visitor sees of a deal or face-up lay: each piece by name, or as many as a caption has room for. */
function pieceCaption(names: readonly string[], prefix: string, suffix = ""): string {
  for (let named = names.length; ; named--) {
    const rest = names.length - named;
    const listed = [...names.slice(0, named), ...(rest > 0 ? [`${rest} more`] : [])];
    const all = [listed.slice(0, -1).join(", "), listed.at(-1)].filter(Boolean).join(" and ");
    const text = `${prefix} ${all}.${suffix}`;
    if (text.length <= CAPTION_LIMIT || named === 0) return text;
  }
}

/**
 * What one visitor at `spaceId` may know of a private `visitor.holding` event: a piece by its name only
 * where it was dealt, shown or passed to them, or played. `undefined` where it is none of theirs.
 */
function describeHolding(
  state: WorldState,
  payload: unknown,
  reader: Parameters<typeof samePerson>[0],
  spaceId: SpaceId,
  policy: VisitorMap | undefined,
) {
  if (
    visitorActivityFact.safeParse(payload).success ||
    assignedStartOf(payload) ||
    sealedFactOf(payload) ||
    quoteChangesOf(payload)
  )
    return undefined;
  const fact = decodeHoldingFact(payload);
  const pieceName = (piece: string) => sentenceName(holdingPiece(policy?.holdings, fact, piece));
  if (fact.action !== "dealt" && !("spaceId" in fact)) return undefined;
  const own = samePerson(fact.by, reader);
  if (fact.action === "dealt") {
    const pieces = fact.pieces.map(pieceName);
    return own && pieces.length
      ? ({
          own: false,
          alone: true,
          modality: "sight",
          text: pieceCaption(
            pieces,
            "You are dealt",
            state.place ? ` ${handCrossing(policy?.holdings, fact.holding).notice}` : "",
          ),
          people: [],
        } as const)
      : undefined;
  }
  if (fact.spaceId !== spaceId) return undefined;
  // Everyone the words name but whoever reads them.
  const people = ("to" in fact ? [fact.by, fact.to] : [fact.by])
    .filter((one) => !samePerson(one, reader))
    .map((one) => personaHolder(one.personaId as WorldPersonaId));
  const who = own
    ? "You"
    : subjectName(residentPlayer(policy, fact.by) ?? publicVisitor(state, fact.by.personaId));
  if (fact.action === "laid" || fact.action === "drew") {
    const text =
      fact.action === "drew"
        ? own
          ? `You drew ${pieceName(fact.piece)}.`
          : `${who} drew a piece.`
        : fact.face === "up"
          ? pieceCaption(fact.pieces.map(pieceName), `${who} laid`)
          : `${who} laid pieces face down.`;
    return { own, alone: fact.action === "drew" && own, modality: "sight", text, people } as const;
  }
  if (fact.action === "played")
    return {
      own,
      alone: false,
      modality: "sound",
      text: `${who} played ${pieceName(fact.piece)}.`,
      people,
    } as const;
  const did = fact.action === "shown" ? "showed" : fact.action;
  if (samePerson(fact.to, reader))
    return {
      own: false,
      alone: true,
      modality: "sight",
      text: `${who} ${did} you ${pieceName(fact.piece)}.`,
      people,
    } as const;
  const to = handlingName(
    residentPlayer(policy, fact.to) ?? publicVisitor(state, fact.to.personaId),
  );
  return {
    own,
    alone: own,
    modality: "sight",
    text: `${who} ${did} ${to} ${own ? pieceName(fact.piece) : "something hidden"}.`,
    people,
  } as const;
}

/**
 * What an event tells this visitor of a sealed round of a game they play: that it waits for them, why
 * it closed and what was chosen, or, to them alone, what came of their own orders.
 */
function describeRound(
  event: { readonly type: string; readonly payload?: unknown },
  policy: VisitorMap | undefined,
  state: WorldState,
  reader: Parameters<typeof samePerson>[0],
): { readonly category: string; readonly text: string; readonly wait?: string } | undefined {
  if (event.type === VISITOR_HOLDING) {
    const fact = sealedFactOf(event.payload);
    return fact?.action === "round-told" && samePerson(fact.told, reader)
      ? { category: ROUND_ALONE, text: clipped(toldText(fact.told)) }
      : undefined;
  }
  const fact = roundNewsOf(event.payload);
  const open = fact && state.games?.open.find(({ gameId }) => gameId === fact.gameId);
  const game = policy?.games?.find(({ id }) => id === open?.game);
  if (!open || !game) return undefined;
  const phase = gamePhase(game, open);
  if (
    phase?.rule !== "sealed" ||
    !open.players.some((one) => one.status === "playing" && samePerson(one, reader))
  )
    return undefined;
  if (fact.action === "game-closed") {
    const { round, by, chosen } = fact;
    const told = (chosen?.results ?? []).map(({ name, by: who, amount }) => {
      const named =
        who &&
        (samePerson(who, reader)
          ? "you"
          : handlingName(residentPlayer(policy, who) ?? publicVisitor(state, who.personaId)));
      if (amount !== undefined) return `${named} won with a bid of ${amount}`;
      return named ? `${name} went to ${named}` : `${name} was chosen`;
    });
    const came = !chosen ? "" : told.length ? ` ${told.join("; ")}.` : " Nothing was chosen.";
    const why = by === "time" ? "its time was up" : "everyone's orders were in";
    const text = clipped(`Round ${round} of ${game.name} closed: ${why}.${came}`);
    return { category: ROUND, text };
  }
  const { turn, news } = fact;
  const seat = turn.seats.find((one) => samePerson(one, reader));
  if (!seat || seat.done) return undefined;
  const until = turn.deadline
    ? ` It closes at ${new Date(Number(turn.deadline)).toISOString().slice(0, 16).replace("T", " ")} UTC.`
    : "";
  const waits = {
    opened: "is open and waits",
    reminder: "still waits",
  }[news];
  const says = `Round ${turn.round} of ${game.name} ${waits} for your orders.`;
  return { category: ROUND_TURN, wait: turnKey(fact.gameId, turn), text: `${says}${until}` };
}

/** The perception policy an installed pack declares, if it does. */
export function installedPerceptionPolicy({
  resources,
}: Pick<InstalledWorldResources, "resources">): WorldPerceptionPolicy | undefined {
  // Read once per installed pack kept: decoding its policies walks every thing they describe.
  const read = perceptionPolicies.get(resources);
  if (read !== undefined) return read.policy;
  const policy = perceptionPolicyOf(
    resources
      .filter((r) => r.kind === "policies")
      .map(({ id, version, content, path }) => ({
        id,
        version,
        value: decodeResource(content, path),
      })),
  );
  perceptionPolicies.set(resources, { policy });
  return policy;
}

const perceptionPolicies = new WeakMap<
  InstalledWorldResources["resources"],
  { readonly policy: WorldPerceptionPolicy | undefined }
>();

/** Whether the policy allows full detail at the shared visitor origin. */
export function recognisesVisitorsAt(
  state: WorldState,
  installed: Pick<InstalledWorldResources, "resources">,
  spaceId: SpaceId,
  personaId: string,
  modality: "sound" | "sight",
) {
  const policy = installedPerceptionPolicy(installed);
  if (!policy) return true;
  const anchor = { observerId: `scene:${personaId}`, spaceId, ceiling: "full" } as const;
  return perceivesVisitor(state, policy, anchor, `presence:visitor:${state.revision}`, modality);
}

/** The visitor and place a join or movement perception is about. */
export interface TransitionSubject {
  readonly personId: string;
  readonly placeId: string;
}

/** The event a perception is of; what a listener alone heard names no more of its own. */
export type PerceivedSource = {
  readonly crossingMovementId?: string;
  readonly repeatedCrossing?: boolean;
  readonly hearing?: ReturnType<ReturnType<typeof describeHearing>>;
  readonly outcome?: "won" | "ended";
  readonly eventId: string;
  readonly wait?: string;
  readonly residentSpeaker?: ReturnType<typeof residentPlayer>;
} & Partial<
  Pick<StoredEvent, "type" | "causationId" | "principalId" | "recordedAt" | "attribution">
>;

/** What a resident said aloud, and its name. */
export interface ResidentLine extends ReturnType<typeof nameReading> {
  readonly id: string;
  readonly name: string;
  readonly text: string;
  readonly sources?: readonly JournaledSource[];
}

type SceneVisitor = VisitorObserver & { readonly policy: VisitorPolicy };

// The resolver returns public handles. Phrase those against the same labels as look, which in
// the dark names its place only "Darkness" and shows no way out.
export function publicLabels(visitor: SceneVisitor, lit: boolean): VisitorPolicy {
  const { policy } = visitor;
  return {
    ...policy,
    spaces: lit
      ? policy.spaces
      : policy.spaces.map((space) => ({
          ...space,
          name: "Darkness",
          description: "It is too dark to see.",
        })),
    entities: policy.entities.flatMap((item) => visitorItem(policy, visitor, item, lit) ?? []),
  };
}

// The player knows their own handling, never the contents moved with it or a character's response.
function noteHandling(
  event: StoredEvent,
  visitors: VisitorMap,
  visitor: SceneVisitor | undefined,
  write: (event: StoredEvent, item: { id: string; name: string }, verb: string) => void,
) {
  const handled = (id: string, verb: string) => {
    const item = visitorItemById(visitors, id);
    const shown = item && visitorItem(visitors, visitor, item, true);
    if (shown) write(event, shown, `You ${verb}`);
  };
  if (event.type === VISITOR_SENSE) {
    const fact = decodeVisitorSense(event);
    if (fact.kind === "light-changed" && !fact.asked)
      handled(fact.objectId, fact.burning ? "lit" : "put out");
  }
  if (event.type === VISITOR_MOBILITY) {
    const { action, asked, fitPart, acceptedGiftId } = event.payload as MobilityPayload;
    if (!asked && !fitPart && action.kind !== "crossSpace")
      handled(
        action.objectId,
        {
          pickup: "picked up",
          drop: "put down",
          give: acceptedGiftId ? "accepted" : "gave away",
          placeInContainer: "put away",
          removeFromContainer: "took out",
        }[action.kind],
      );
  }
  if (event.type === VISITOR_USE) {
    const use = event.payload as VisitorUsePayload;
    if (!("notice" in use) && !("restoration" in use) && !use.asked && use.use)
      handled(use.targetId, `used ${use.use} on`);
  }
}

function senseCue(
  state: WorldState,
  source: PerceptionSourceEvent,
  policy: WorldPerceptionPolicy,
  anchor: PerceptionAnchor,
  cue: SceneCueHint,
  modality: "sound" | "sight",
  visitor: SceneVisitor | undefined,
): ReturnType<typeof resolveAnchoredPerception> {
  // A crossing leaves the mover at the segment origin until settlement.
  if (cue.pose && cue.objectId) {
    const { frameId, frameVersion, coordinates } = cue.pose;
    const mover = state.entities.find((e) => e.objectId === cue.objectId);
    if (
      !mover ||
      mover.pose.frameId !== frameId ||
      mover.pose.frameVersion !== frameVersion ||
      coordinates.length !== mover.pose.coordinates.length
    )
      return;
    const [x, y, z] = coordinates.map((value) => fixedPoint(BigInt(value)));
    if (x === undefined || y === undefined) return;
    const pose: typeof mover.pose = {
      frameId,
      frameVersion,
      coordinates: z === undefined ? [x, y] : [x, y, z],
    };
    state = {
      ...state,
      entities: state.entities.map((e) => (e === mover ? { ...mover, pose } : e)),
    };
  }
  // A directed or excluded event must never acquire a second, public route via its cue.
  if (perceivable.has(source.kernelEvent.type))
    return resolveAnchoredPerception(
      state,
      source,
      {
        ...policy,
        modalities: { ...policy.modalities, [source.kernelEvent.type]: modality },
      },
      anchor,
      visitor ?? "no-visitor-map",
    );
  if (anchor.ceiling === "none") return;
  const subject = state.entities.find((entity) =>
    cue.objectId === undefined
      ? entity.spaceId === anchor.spaceId
      : entity.objectId === cue.objectId,
  );
  if (!subject || cue.sourceEventId === undefined) return;
  // A public cue appears at its subject, or the room's first entity for weather,
  // just as positionedCues places it. The positioning reference isn't a participant.
  const result = senseSubject(state, policy, anchor, subject, cue.sourceEventId, modality);
  if (!result.ok) return;
  const sensed = result.value.perceptions.find((p) => p.observerId === anchor.observerId);
  const reason = result.value.reasons.find(
    (r) => r.observerId === anchor.observerId && r.observerKind === "actor",
  );
  if (!sensed || reason?.outcome !== "included") return;
  return {
    reasonCode: reason.code,
    resolverVersion: result.value.resolverVersion,
    detailLevel: anchor.ceiling === "reduced" ? "reduced" : sensed.detailLevel,
    modality: sensed.modality,
    spaceId: anchor.spaceId,
    simulationTime: source.kernelEvent.simulationTime,
  };
}

export async function readScenePerceptions(
  client: PostgreSqlClient,
  reader: PostgreSqlWorldOwnerReader,
  context: TrustedExecutionContext,
  attachment: SceneConnectionView,
  request: SceneFeedRequest & {
    readonly inputs?: import("./stay-history.js").SceneInputs;
    readonly stay?: import("./stay-history.js").StayHistory;
    readonly policies?: InstalledWorldResources;
    readonly worldMedia?: string | undefined;
    readonly onVisibleTransition?: (cursor: string, personId: string, arrived: boolean) => void;
    /**
     * The world reads this for a member who is away, whose own senses then decide what is perceived.
     * What they alone heard of a standing sound is left out: nobody did it, so it is no news.
     */
    readonly absent?: true;
    /** A resident's words the reader heard: their frame carries them only in its description. */
    readonly onResidentSpeech?: (cursor: string, actorId: string, text: string) => void;
    /**
     * A player's notebook reads what they perceived from `after` through this event, only while they
     * have a place in the world. It takes in what they did with others, and each place they came into.
     */
    readonly notebook?: {
      readonly writings: ReadonlyMap<string, readonly string[]>;
      readonly through: bigint;
      readonly facts: readonly CarryingFact[];
      readonly replay: ReplayBudget;
      handled?(
        event: StoredEvent,
        item: { id: string; name: string },
        verb: string,
        other?: { id: string; name: string },
      ): void;
      /** `sees`: whether their body has sight, without which a room is only what stands in it. */
      arrived(event: StoredEvent, room: SceneSpaceDescription, sees: boolean): void;
      /** They stood in a place that was not dark to them. */
      stoodIn(spaceId: SpaceId): void;
    };
    readonly mediaHistory?: {
      objectId: string;
      perceived(event: StoredEvent): void;
      /** `resident`: who it was, as this visitor's senses name them, when it was no visitor. */
      placed(
        event: StoredEvent,
        act: "drop" | "recalled" | "give" | "placeInContainer",
        id: string,
        resident?: Parameters<typeof nameReading>[0] & {
          readonly id: string;
          readonly name: string;
        },
      ): void;
    };
    readonly guestEvidence?: {
      readonly countRepeats?: boolean;
      /** Only a report can cite speech heard before a later mute. */
      readonly heardBeforeMute?: (journalId: string) => Promise<boolean>;
      /** The player look has already loaded the policies for this cut. */
      readonly claimed?: import("./guest-perceptions.js").ClaimedLook;
      readonly lookResources?: InstalledWorldResources;
      readonly replay?: LookReplay;
      readonly muted?: ReadonlySet<string>;
      /** A kept look supplies a committed cut, but only a subset of its world. */
      readonly glance?: {
        readonly partitionId: PartitionId;
        readonly packContentHash: string;
        readonly coveredHeadSequence: bigint;
        readonly document: { readonly state: WorldState };
      };
      /** A recap keeps its own bounded items and needs no copy of the scene frames. */
      readonly page?: { readonly through: bigint; complete(): boolean };
      transition?(
        before: WorldState,
        state: WorldState,
        event: StoredEvent,
        onRound?: boolean,
        /** Who asked a resident for this act, when this player asked or heard it asked. */
        asker?: string,
      ): void;
      readonly describeHearings?: boolean;
      hearing?(id: string, sequence: bigint): void;
      replayed?(event: StoredEvent, before: WorldState, state: WorldState): void;
      joined(sequence: bigint): void;
      /** A player met in the light or named in a direct exchange. */
      introduced?(id: string): void;
      changed?(text: string, ids: readonly (string | undefined)[]): void;
      perceived(
        frame: ScenePerception,
        sequence: bigint,
        source: PerceivedSource,
        category: string,
        subject?: TransitionSubject,
        said?: ResidentLine,
        /** The others its words name as taking part. */
        people?: readonly Holder[],
      ): void;
    };
  },
): Promise<SceneFeedResult> {
  const { audience } = attachment;
  const { worldMembershipId, personaId, principalId, tenantId } = context;
  // Whoever acts in a preview is given there only the right to act, and their notebook is read by it.
  const acting =
    (request.notebook !== undefined || request.mediaHistory !== undefined) &&
    audience.timelineId.startsWith("branch:");
  // Only the player look folds introductions. The socket and ordinary guest feed
  // still require observation, even when they supply other evidence callbacks.
  const recognising = request.guestEvidence?.introduced !== undefined && !isWorldWatcher(context);
  assertWorldCommandContext(context, audience, acting || recognising ? undefined : OBSERVE_GRANT);
  if (
    principalId !== attachment.principalId ||
    !context.privacyCeiling.allowedCategories.includes("public_scene")
  )
    throw new AuthorizationRefusedError("scene principal refused");
  if (!worldMembershipId || !personaId) return { frames: [] };
  const authorization = {
    tenantId,
    principalId,
    privacyCeiling: { version: 1 as const, allowedCategories: ["public_scene" as const] },
  };
  const claimed = request.guestEvidence?.claimed;
  const installed =
    request.policies ??
    (recognising || claimed ? request.guestEvidence?.lookResources : undefined) ??
    (await reader.installedResources(
      authorization,
      audience,
      request.describe ? ["policies", "archetypes"] : "policies",
    ));
  const resources = installed.resources
    .filter((r) => r.kind === "policies")
    .map(({ id, version, content, path }) => ({
      id,
      version,
      value: decodeResource(content, path),
    }));
  const policy = perceptionPolicyOf(resources);
  const declared = resources.find(
    ({ value }) =>
      typeof value === "object" &&
      value !== null &&
      "type" in value &&
      value.type === VISITOR_POLICY_TYPE,
  );
  const visitors = declared ? parseVisitorPolicy(declared.value) : undefined;
  if (!policy && !visitors && !request.describe) return { disabled: true, frames: [] };
  const glance = request.guestEvidence?.glance;
  const stored = request.stored ?? glance ?? (await reader.hydrate(authorization, audience));
  if (stored.packContentHash !== installed.contentHash)
    throw new AuthorizationRefusedError("scene pack changed");
  const head = stored.coveredHeadSequence;
  const scope = { ...audience, partitionId: stored.partitionId };
  const watching = isWorldWatcher(context);
  const lookReplay = recognising ? request.guestEvidence?.replay : claimed?.news.replay;
  let muted = request.inputs?.muted ?? (lookReplay ? request.guestEvidence?.muted : undefined);
  const mutedAuthors = async () => (muted ??= await mutedPlayers(client, context));
  const visitorScope = { ...scope, worldMembershipId, personaId, watching };
  const listener = request.inputs?.listener(visitorScope);
  const identity = { principalId, worldMembershipId, personaId };
  const caller = {
    ...authorization,
    callerKind: context.callerKind,
    authentication: context.authentication,
  };
  // Scene observers without visitor authority may not know what a visitor knows.
  const unlessRefused = <T>(read: Promise<T>) =>
    read.catch((error: unknown) => {
      if (error instanceof AuthorizationRefusedError) return undefined;
      throw error;
    });
  const readFacts = () =>
    request.inputs
      ? Promise.resolve(request.inputs.facts)
      : lookReplay
        ? Promise.resolve(lookReplay.facts)
        : request.notebook
          ? Promise.resolve(request.notebook.facts)
          : reader.installedFacts(authorization, audience, installed);
  let facts: ReturnType<typeof readFacts> | undefined;
  const factsOf = () => (facts ??= readFacts());
  let bodySenses: Promise<ReturnType<typeof visitorBodySenses>> | undefined;
  /** The senses the pack gives its visitors' bodies: asked only once there is something to sense. */
  const bodySensesOf = () => {
    bodySenses ??= visitors
      ? factsOf().then((facts) =>
          visitorBodySenses(playerMap({ ...visitors, facts }, stored.document.state, identity)),
        )
      : Promise.resolve(FACT_SENSES);
    return bodySenses;
  };
  const sees = async () => (await bodySensesOf()).includes("sight");
  const sensing = visitors && usesVisitorSenses(visitors) ? visitors : undefined;
  const mayVisit = async () =>
    visitors !== undefined &&
    (request.inputs
      ? !!listener
      : lookReplay !== undefined ||
        (await unlessRefused(
          (request.absent ? requireAbsentVisitor : requireVisitor)(
            client,
            caller,
            visitorScope,
          ).then(() => true),
        )) === true);
  const observerIn = (state: WorldState, admitted: boolean): SceneVisitor | undefined =>
    sensing && {
      policy: sensing,
      personaId,
      senses: sensesOf(visitorsOf(state), admitted ? identity : undefined),
    };
  // Where an observer stands who has no place of their own in the world.
  const unjoined = visitors && watching ? watcherPlace(visitors) : audience.spaceId;
  /** Null once the visitor left the world; undefined for an observer who never joined it. */
  const placeIn = (state: WorldState) =>
    visitors
      ? state.visitors?.find((body) => visitorKey(body) === visitorKey(identity))?.spaceId
      : undefined;
  const anchorIn = (state: WorldState): SpaceId => placeIn(state) ?? unjoined;
  /** What visitors hold, without what was withdrawn since from this place's past. */
  const holdingsIn = async (state: WorldState): Promise<readonly Possession[]> => {
    const { held: all, isBrought } = visitorsOf(state);
    const held = all();
    if (!visitors || !held.some(({ objectId }) => isBrought(objectId))) return held;
    const gone =
      request.inputs?.withdrawn ??
      lookReplay?.withdrawn ??
      (await withdrawnThings(client, authorization, scope));
    return held.filter(({ objectId }) => !gone.has(objectId));
  };
  const state = stored.document.state;
  if (request.presence !== undefined) {
    const through = request.presenceThrough ?? head;
    let historical: WorldState | undefined;
    if (through < head && visitors) {
      // Movement notifications may queue behind later moves and transfers of a burning light.
      for await (const entry of sceneHistory(
        client,
        authorization,
        scope,
        stored.packContentHash,
        through,
        through,
        request,
        (value) => {
          historical = value;
        },
      )) {
        if (!entry) break;
      }
      if (!historical)
        return {
          frames: [],
          room: {
            spaceId: anchorIn(stored.document.state),
            canSeeVisitors: false,
            inhabitants: [],
          },
        };
    }
    const state = historical ?? stored.document.state;
    const place = placeIn(state);
    if (place === null) return { frames: [] };
    const spaceId = place ?? unjoined;
    // Built rooms read as the visitor's own look and moves read them, not as the pack's lots.
    const map = visitors
      ? commonsVisitorMap(visitors, state.commons, personaId, state.simulationTime, spaceId)
      : sceneLabels(state, spaceId);
    const room = map.spaces.find((entry) => entry.id === spaceId);
    if (!room || room.denyEntry !== undefined) return { frames: [] };
    const visitor = observerIn(state, !!sensing && (await mayVisit()));
    if ((visitor && visitorDark(map, spaceId, state, visitor.senses)) || !(await sees()))
      return { frames: [], room: { spaceId, canSeeVisitors: false, inhabitants: [] } };
    const anchor = { observerId: `scene:${personaId}`, spaceId, ceiling: "full" } as const;
    const visible = (subject?: WorldState["entities"][number]) => {
      if (!policy) return true;
      const result = senseSubject(
        state,
        policy,
        anchor,
        subject,
        `presence:${subject?.objectId ?? "visitor"}:${state.revision}`,
        "sight",
      );
      return hasFullDetail(result, anchor.observerId);
    };
    const canSeeVisitors = visible();
    if (!request.presence)
      return { frames: [], room: { spaceId, canSeeVisitors, inhabitants: [] } };
    const possessions = visitors ? await holdingsIn(state) : [];
    const look = lookAsVisitor(map, spaceId, state, possessions, visitor ?? "public");
    if (!look.ok) return { frames: [] };
    const actors = new Map(
      state.entities
        .filter(
          (entry) =>
            entry.conversationMode ||
            (policy && declaredActors(policy).has(entry.objectId)) ||
            (entry.actor !== undefined &&
              (state.lifecycle === undefined || entry.lifecycle?.status !== "dead")),
        )
        .map((entry) => {
          const item = visitor && map.entities.find((item) => item.id === entry.objectId);
          return [
            item ? visitorItem(map, visitor, item, true)?.id : entry.objectId,
            entry,
          ] as const;
        }),
    );
    const inhabitants = look.entities.flatMap(({ id, name }) => {
      const subject = actors.get(id);
      if (!subject || !visible(subject)) return [];
      return [{ kind: "inhabitant" as const, id, name }];
    });
    return { frames: [], room: { spaceId, canSeeVisitors, inhabitants } };
  }
  if (request.describe) {
    const possessions = visitors ? await holdingsIn(state) : [];
    const behavior = state.surfaces
      ? installedWorldBehaviorPack(
          installed,
          resources.map(({ value }) => value),
        ).policy
      : undefined;
    // Even a world without hidden things or lights needs the visitor's own crossings.
    const visitor = (await mayVisit())
      ? { personaId, senses: sensesOf(visitorsOf(state), identity) }
      : undefined;
    const spaceId = anchorIn(state);
    const room = describeRoom(
      state,
      spaceId,
      visitors &&
        (await withGameWritings(
          client,
          authorization,
          scope,
          commonsVisitorMap(
            {
              ...visitors,
              bodySenses: await bodySensesOf(),
              ...(visitor && state.games && { gameActor: identity }),
            },
            state.commons && visibleCommons(state.commons, await mutedAuthors()),
            personaId,
            state.simulationTime,
            spaceId,
          ),
          spaceId,
        )),
      possessions,
      behavior,
      visitor,
    );
    return { frames: room ? [room] : [] };
  }
  const key = JSON.stringify([
    principalId,
    worldMembershipId,
    personaId,
    tenantId,
    scope.worldId,
    scope.timelineId,
    scope.spaceId,
    scope.partitionId,
    scope.interest.selection,
    scope.interest.conversation,
    scope.interest.operator,
    installed.contentHash,
  ]);
  const token = (n: bigint) => `${n}.${sha256Hex(new TextEncoder().encode(`${key}:${n}`))}`;
  const parts = request.cursor && /^(\d{1,19})\.[0-9a-f]{64}$/u.exec(request.cursor);
  // Only a cursor for this audience, within the partition, can select a replay prefix.
  const candidate = parts ? BigInt(parts[1]!) : undefined;
  const resume =
    candidate !== undefined && candidate <= head && token(candidate) === request.cursor
      ? candidate
      : undefined;
  const positions =
    (!lookReplay && !request.stay ? state.games : undefined) &&
    (await scenePositions(
      client,
      authorization,
      scope,
      head,
      request.after === undefined ? resume : 0n,
    ));
  const feedHead = positions?.visible(head) ?? head;
  const position = (n: bigint) => token(positions?.visible(n) ?? n);
  const cursor = token(feedHead);
  const frames: (ScenePerception | ScenePerceptionGap)[] = [];
  // Only the selected sound can cross the sight boundary. Read the trusted style
  // lazily so a normal scene read never parses the world's media assets.
  let acts: Record<string, Record<string, unknown>> | undefined;
  function anonymousDoor(kind?: string, target?: string) {
    if (!kind || !target || !request.worldMedia) return doorResolvers.door;
    if (!acts) {
      const settings: { look?: { radio?: { acts?: typeof acts } } } = JSON.parse(
        request.worldMedia,
      );
      acts = settings.look?.radio?.acts ?? {};
    }
    const choices = acts[kind];
    const effect = choices && Object.hasOwn(choices, target) ? choices[target] : undefined;
    return anonymousDoorResolver(
      typeof effect === "string" || effect === null ? effect : undefined,
    );
  }
  let secretElements: ReadonlySet<string> | undefined;
  // Only the guest read needs journal references. Keep them out of the scene wire format.
  let crossing =
    request.start && request.start.cursor === request.cursor ? request.start.crossing : undefined;
  async function emit(
    sequence: bigint,
    source: PerceivedSource,
    category: string,
    frame: ScenePerception,
    subject?: TransitionSubject,
    said?: ResidentLine,
    people?: readonly Holder[],
  ) {
    if (frame.modality === "sight" && !(await sees())) return;
    // Compare only adjacent lines this reader actually received, after cues and visibility.
    const { description, detailLevel, modality } = frame;
    const movementId = source.crossingMovementId;
    if (
      crossing &&
      movementId === crossing.movementId &&
      description === crossing.description &&
      detailLevel === crossing.detailLevel &&
      modality === crossing.modality
    ) {
      if (request.guestEvidence?.countRepeats)
        request.guestEvidence.perceived(
          frame,
          sequence,
          { ...source, repeatedCrossing: true },
          category,
        );
      return;
    }
    crossing = movementId ? { movementId, description, detailLevel, modality } : undefined;
    if (!request.guestEvidence?.page && !request.mediaHistory) frames.push(frame);
    request.guestEvidence?.perceived(frame, sequence, source, category, subject, said, people);
  }
  // A glance omits distant bodies and things. Resume only from a complete world image.
  let resumeState = glance ? undefined : state;
  const finish = () => ({
    cursor,
    ...(resumeState && {
      start: { cursor, state: resumeState, sequence: head, ...(crossing && { crossing }) },
    }),
    frames,
  });
  if (
    request.after === undefined
      ? !request.cursor || request.cursor === cursor
      : request.after === head
  )
    return finish();
  const floor = request.after === undefined && feedHead > windowSize ? feedHead - windowSize : 0n;
  const previous =
    request.after ??
    (resume !== undefined && resume <= feedHead
      ? (positions?.sequence(resume) ?? resume)
      : undefined);
  if (previous === undefined || previous < 0n || previous > head) {
    frames.push(gap);
    return finish();
  }
  let after = previous;
  if (request.after === undefined && resume !== undefined && resume < floor) {
    frames.push(gap);
    crossing = undefined;
    after = positions?.sequence(floor) ?? floor;
  }
  const page = request.guestEvidence?.page;
  const last = request.notebook?.through ?? (page && page.through < head ? page.through : head);
  const observerId = `scene:${personaId}`;
  const hearings: {
    hearing?: PerceivedSource["hearing"];
    hearingCause?: { act: string; commandId: string };
    eventId: string;
    sequence: bigint;
    simulationTime: bigint;
    description: string;
    spaceId: SpaceId;
  }[] = [];
  // Private hearing captions carry no speaker or participants. Recognition still needs
  // the same visitor admission for the named events in the scene history.
  const heard =
    request.absent || recognising
      ? sensing && (await mayVisit())
        ? []
        : undefined
      : sensing &&
        (request.inputs
          ? listener?.heard.filter((h) => h.sequence <= last)
          : (claimed?.requests.heard ??
            (await unlessRefused(visitorHeard(client, caller, visitorScope, last)))));
  const describe =
    sensing && heard?.length && request.guestEvidence?.describeHearings
      ? describeHearing(sensing)
      : undefined;
  for (const row of heard ?? []) {
    const { change, sequence, simulationTime, spaceId } = row;
    // Public replay may have a gap, but these hearings already belong to this listener.
    // One extra record tells the socket to resume after the page is acknowledged.
    // A shared guest's read (`after`) has no page: it reports every hearing since its last call.
    if (sequence <= previous) continue;
    if (request.after === undefined && hearings.length > SCENE_FEED_WINDOW) break;
    request.guestEvidence?.hearing?.(change.eventId, sequence);
    hearings.push({
      hearing: describe?.(row),
      eventId: change.eventId,
      sequence,
      simulationTime,
      spaceId,
      description: clipped(change.text),
      ...(change.act !== undefined &&
        change.cause !== undefined && {
          hearingCause: { act: change.act, commandId: change.cause },
        }),
    });
  }
  // Merge private evidence with public events before advancing the socket cursor.
  let nextHearing = 0;
  const hearThrough = async (through: bigint) => {
    while (nextHearing < hearings.length && hearings[nextHearing]!.sequence <= through) {
      const { eventId, sequence, simulationTime, description, spaceId, hearing, hearingCause } =
        hearings[nextHearing++]!;
      await emit(sequence, { eventId, ...(hearing && { hearing }) }, "hearing", {
        protocolVersion: 1,
        type: "perception",
        cursor: position(sequence),
        resolverVersion: "visitor-hearing@1",
        ...(hearingCause && { hearingCause }),
        reasonCode: "direct-target",
        modality: "sound",
        simulationTime,
        spaceId,
        detailLevel: "full",
        description,
      });
    }
  };
  let torn: ReadonlySet<string> | undefined;
  let broughtHere: Awaited<ReturnType<typeof visitorBrought>> | undefined = request.inputs
    ? listener?.brought.filter((item) => !request.inputs!.withdrawn.has(item.objectId))
    : lookReplay?.brought;
  async function shownThing(
    at: WorldState,
    visitor: VisitorObserver | undefined,
    objectId: string,
    individual = false,
  ) {
    if (!visitors) return;
    const show = (map: VisitorMap, item: VisitorMap["entities"][number]) =>
      individual ? knownVisitorItem(map, visitor, item) : visitorItem(map, visitor, item, true);
    const known = visitorItemById(visitors, objectId);
    if (known) return show(visitors, known);
    // The thing is named only as this listener's own senses show it.
    let map: VisitorMap = visitors;
    const thing = findEntity(at.entities, objectId);
    // Amounts and broken pieces get their names from the world at the event.
    if (thing?.made || thing?.damage?.piece)
      map = withAmounts(map, behaviorPolicyOf(resources.map(({ value }) => value))?.amounts, at);
    // What a visitor brought is named by the bringing rules; the words on it are never read here.
    if (thing && isBroughtArchetype(thing.archetypeId)) {
      if (!request.inputs)
        broughtHere ??= await unlessRefused(visitorBrought(client, caller, visitorScope, head));
      map = withBrought(map, broughtHere ?? []);
    }
    const item = visitorItemById(map, objectId);
    return item && show(map, item);
  }
  // A visible act can carry its own illumination notice. Flush any unclaimed change
  // before the next event, including when an unrelated projection continued early.
  let pendingLight: (() => Promise<void>) | undefined;
  for await (const entry of sceneHistory(
    client,
    authorization,
    scope,
    stored.packContentHash,
    after,
    last,
    {
      ...request,
      ...(lookReplay && { lookReplay }),
      ...(claimed && { claimed }),
      bodyChanges: !!(
        state.elements?.fire ||
        visitors?.playerNeeds?.harmSteps ||
        visitors?.playerNeeds?.dangers ||
        visitors?.playerNeeds?.setback
      ),
      ...(after === previous ? {} : { cursor: position(after) }),
      ...(request.notebook && { replay: request.notebook.replay }),
    },
    glance
      ? (complete) => {
          resumeState = complete;
        }
      : undefined,
    request.guestEvidence?.replayed,
  )) {
    if (pendingLight) {
      await pendingLight();
      pendingLight = undefined;
    }
    if (page?.complete()) return finish();
    if (!entry) {
      if (!frames.length) frames.push(gap);
      await hearThrough(last);
      return finish();
    }
    const { event, kernelEvent, state: at } = entry;
    const actingPersona: WorldPersonaId | undefined = event.attribution.personaId;
    const person = (id: string, state = at) =>
      (id === actingPersona ? residentPlayer(visitors, event.attribution) : undefined) ??
      publicVisitor(state, id);
    if (request.guestEvidence?.transition) {
      let asker: string | undefined;
      if (actingPersona && askedResident(event)) {
        const room = placeIn(entry.before);
        if (
          event.principalId === principalId &&
          actingPersona === personaId &&
          event.attribution.worldMembershipId === worldMembershipId
        )
          asker = "You";
        else if (
          room &&
          visitorsOf(entry.before).body(visitorOf(event.attribution))?.spaceId === room &&
          (await bodySensesOf()).includes("hearing") &&
          (!policy ||
            perceivesVisitor(
              entry.before,
              policy,
              { observerId, spaceId: room, ceiling: "full" },
              event.eventId,
              "sound",
            ))
        )
          asker = person(actingPersona, entry.before).name;
      }
      request.guestEvidence.transition(entry.before, at, event, kernelEvent?.onRound, asker);
    }
    const media = request.mediaHistory;
    const handled = request.notebook?.handled;
    const change =
      (handled || media) && visitors ? thingAct(event, entry.before, at, visitors) : undefined;
    const passed = media && residentPlacement(event, kernelEvent, entry.before, at, media.objectId);
    // Placements outside the mobility commands have their own witnesses. Decide at
    // the event cut, while the former holder and both sides of a departure are known.
    if (
      media &&
      visitors &&
      (passed ||
        event.type === VISITOR_COMMONS ||
        event.type === VISITOR_TRANSITION ||
        kernelEvent?.type === "lift.set-down" ||
        entry.before.holdsFor !== at.holdsFor) &&
      placeIn(at)
    ) {
      const id = media.objectId;
      const fact =
        event.type === VISITOR_COMMONS ? (event.payload as { fact?: unknown }).fact : undefined;
      const recall = recallFactOf(fact);
      const release = parseHoldFact(fact);
      const own =
        event.principalId === principalId &&
        actingPersona === personaId &&
        event.attribution.worldMembershipId === worldMembershipId;
      const prior = findEntity(entry.before.entities, id);
      const room = anchorIn(at);
      const observer = observerIn(at, heard !== undefined);
      const visible = async () =>
        prior?.spaceId === room &&
        !(observer && visitorDark(observer.policy, room, at, observer.senses)) &&
        (await sees()) &&
        (!policy ||
          perceivesVisitor(
            at,
            policy,
            { observerId, spaceId: room, ceiling: "full" },
            event.eventId,
            "sight",
          )) &&
        (await shownThing(entry.before, observer, id, true));
      if (recall?.objectId === id && actingPersona) {
        const holder = prior?.heldBy;
        if (
          own ||
          (holder?.kind === "persona" &&
            holder.personaId === personaId &&
            prior?.spaceId === room &&
            (await shownThing(entry.before, observer, id, true)))
        )
          media.placed(event, "recalled", actingPersona);
      } else if (
        release?.action === "release-holds" &&
        own &&
        release.roots.some((root) => root.objectId === id && !root.returned)
      ) {
        media.placed(event, "drop", release.by);
      } else if (kernelEvent?.type === "lift.set-down" && kernelEvent.payload.objectId === id) {
        const { by, bearers } = kernelEvent.payload;
        const carrying = bearers.some(
          (one) => one.kind === "persona" && one.personaId === personaId,
        );
        if (
          by.kind === "persona" &&
          ((await visible()) || (carrying && by.personaId === personaId))
        )
          media.placed(event, "drop", by.personaId);
        else if (by.kind === "character" && (await visible())) {
          const resident = await shownThing(entry.before, observer, by.objectId);
          if (resident) media.placed(event, "drop", resident.id, resident);
        }
      } else if (passed) {
        const { by, act, to } = passed;
        const received = to?.kind === "persona" && to.personaId === personaId;
        // Whoever asked for it has the answer, even in the dark.
        if (received || (own && askedResident(event)) || (await visible())) {
          const resident = await shownThing(entry.before, observer, by);
          if (resident) media.placed(event, act, resident.id, resident);
        }
      } else if (event.type === VISITOR_TRANSITION && actingPersona && !own) {
        const holder = prior?.heldBy;
        const held = holder?.kind === "persona" && holder.personaId === actingPersona;
        const lifted = entry.before.lifts?.some(
          (l) =>
            l.up &&
            l.objectId === id &&
            l.bearers.some((one) => one.kind === "persona" && one.personaId === actingPersona),
        );
        const left = findEntity(at.entities, id);
        if (
          (held || lifted) &&
          left &&
          !left.heldBy &&
          left.spaceId === room &&
          !at.lifts?.some((l) => l.objectId === id && l.up) &&
          placeBefore(decodeVisitorTransition(event)) === room &&
          (await visible())
        )
          media.placed(event, "drop", actingPersona);
      }
      if (entry.before.holdsFor !== at.holdsFor) {
        for (const { action, hold } of holdChanges(event, entry.before, at)) {
          if (
            action !== "set-down" ||
            hold.objectId !== id ||
            (visitorKey(hold.asker) !== visitorKey(identity) &&
              (!hold.player || visitorKey(hold.player) !== visitorKey(identity)))
          )
            continue;
          if (hold.helper.kind === "persona") media.placed(event, "drop", hold.helper.personaId);
          else {
            const helper = await shownThing(entry.before, observer, hold.helper.objectId);
            if (helper) media.placed(event, "drop", helper.id, helper);
          }
        }
      }
    }
    if (passed) continue;
    // A media read folds the whole scene but needs no descriptions of unrelated events.
    if (
      media &&
      change?.id !== media.objectId &&
      change?.other !== media.objectId &&
      placedThing(event) !== media.objectId
    )
      continue;
    await hearThrough(event.partitionSequence);
    const ownVisit =
      event.type === VISITOR_TRANSITION &&
      event.principalId === principalId &&
      event.attribution.personaId === personaId &&
      event.attribution.worldMembershipId === worldMembershipId;
    const spaceId = anchorIn(at);
    const entering = ownVisit && comesIn(decodeVisitorTransition(event));
    if (entering) request.guestEvidence?.joined(event.partitionSequence);

    // Resolve against the two journal states, before movement and handling take their own
    // paths below. A player reading a backlog need not have been in today's room then.
    const exposure = kernelEvent?.type === "elements.changed" ? kernelEvent.payload : undefined;
    const boundary = exposure?.changes;
    const before = entry.before;
    const changed =
      at.elements?.fire &&
      (entering ||
        before.visitors !== at.visitors ||
        before.entities !== at.entities ||
        before.elements !== at.elements ||
        before.commons !== at.commons ||
        ((policy || visitors?.commons) && before.simulationTime !== at.simulationTime) ||
        before.weather !== at.weather ||
        before.fastenings !== at.fastenings);
    const ordinaryScene = request.after === undefined && !request.notebook;
    if (
      !media &&
      (boundary || changed) &&
      (watching || placeIn(at) || (ordinaryScene && boundary))
    ) {
      const senses = await bodySensesOf();
      const listener = (world: WorldState, room: string) => ({
        map:
          visitors && world.elements?.fire
            ? commonsVisitorMap(visitors, world.commons, personaId, world.simulationTime, room)
            : visitors,
        observerId,
        personaId,
        senses,
        spaceId: room,
      });
      const previous =
        !entering && at.elements?.fire && (placeIn(before) || watching || ordinaryScene)
          ? elementImpressions(before, policy, [], {
              ...listener(before, anchorIn(before)),
              dark: false,
              fireOnly: true,
            }).get(observerId)
          : undefined;
      const visitor = observerIn(at, heard !== undefined);
      const impression = elementImpressions(at, policy, boundary ?? [], {
        ...listener(at, spaceId),
        previous,
        fireOnly: !boundary,
        dark: !!visitor && visitorDark(visitor.policy, spaceId, at, visitor.senses),
      }).get(observerId);
      if (impression) {
        const { modality, detailLevel, reasonCode, waterCues, waterLevels, fireCues, reducedFire } =
          impression;
        const words = [
          ...fireCues.map(({ cue, exit }) => {
            if (!exit) return elementDescriptions[cue];
            if (cue === "firelight") return `Firelight flickers through the ${exit} exit.`;
            if (cue === "smoke") return `Smoke drifts in through the ${exit} exit.`;
            return `You hear fire crackling through the ${exit} exit.`;
          }),
          ...waterCues.map(({ cue, exit }) =>
            exit ? `You hear water splashing through the ${exit} exit.` : elementDescriptions[cue],
          ),
          ...waterLevels.map((reading) => reading.description),
        ].join(" ");
        const ways = reducedFire.flatMap(({ modality, exit }) =>
          modality === "sound" && exit ? [`You hear something through the ${exit} exit.`] : [],
        );
        const full =
          words.length > CAPTION_LIMIT && waterLevels.length
            ? "The water is at level " + waterLevels[0]!.level + "."
            : clipped(words);
        await emit(event.partitionSequence, event, modality, {
          protocolVersion: 1,
          type: "perception",
          cursor: position(event.partitionSequence),
          modality,
          simulationTime: event.simulationTime,
          spaceId,
          resolverVersion: RESOLVER_VERSION,
          reasonCode,
          detailLevel,
          ...(waterLevels.length && { waterLevels }),
          description:
            detailLevel === "full"
              ? full
              : ways.length && modality === "sound"
                ? clipped(ways.join(" "))
                : describePerception(visitors, {
                    type: event.type,
                    modality,
                    spaceId,
                    detailLevel,
                  }),
        });
      }
    }
    if (visitors && !watching && before.deliveries !== at.deliveries) {
      const warning =
        kernelEvent?.type === "delivery.due" && kernelEvent.payload.outcome === "warning"
          ? kernelEvent.payload.deliveryId
          : undefined;
      const release =
        kernelEvent?.type === "delivery.acted"
          ? kernelEvent.payload.action === "delivery-release"
          : event.type === VISITOR_COMMONS &&
            (event.payload as { fact?: { action?: string } }).fact?.action === "delivery-release";
      for (const description of deliveryNotices(
        before,
        at,
        visitors,
        personaId,
        (id) => publicVisitor(at, id).name,
        release,
        warning,
      )) {
        await emit(event.partitionSequence, event, DELIVERY, {
          protocolVersion: 1,
          type: "perception",
          cursor: position(event.partitionSequence),
          resolverVersion: "visitor-delivery@1",
          reasonCode: "direct-target",
          modality: "system",
          simulationTime: event.simulationTime,
          spaceId,
          detailLevel: "full",
          description: clipped(description),
        });
      }
    }
    const needs = visitors?.playerNeeds;
    if ((needs?.dangers || needs?.harmSteps) && entry.before.visitors !== at.visitors) {
      const body = visitorsOf(at).body(identity);
      if (body?.spaceId) {
        const texts = needs.dangers
          ? playerDangerWarnings(visitorsOf(entry.before).body(identity), body, needs.dangers)
          : [];
        const injuries =
          needs.harmSteps && !watching ? personalHarm(event.payload, kernelEvent, identity) : [];
        for (const text of [...texts, ...injuries]) {
          await emit(event.partitionSequence, { eventId: event.eventId }, DANGER, {
            protocolVersion: 1,
            type: "perception",
            cursor: position(event.partitionSequence),
            resolverVersion: injuries.includes(text) ? HARM_RESOLVER : "visitor-danger@1",
            reasonCode: "direct-target",
            modality: "system",
            simulationTime: event.simulationTime,
            spaceId,
            detailLevel: "full",
            description: clipped(text),
          });
        }
      }
    }
    if (
      event.type === CLOCK_POLICY_CHANGED &&
      (event.payload as { reason: string }).reason === VISITOR_WAIT
    ) {
      const { clockPolicy } = event.payload as { clockPolicy: CanonicalNode };
      const clock = decodeTimelineClockPolicy(decodeCanonicalNode(clockPolicy));
      const skip =
        !watching &&
        skipRequests(clock, at, identity).find(
          ({ player }) =>
            player.principalId === event.principalId &&
            player.worldMembershipId === event.attribution.worldMembershipId &&
            player.personaId === event.attribution.personaId,
        );
      if (skip)
        await emit(event.partitionSequence, { ...event, wait: skip.wait }, "skip", {
          protocolVersion: 1,
          type: "perception",
          cursor: position(event.partitionSequence),
          resolverVersion: "visitor-skip@1",
          reasonCode: "direct-target",
          modality: "sound",
          simulationTime: event.simulationTime,
          spaceId,
          detailLevel: "full",
          description: "The others want to skip ahead and wait for your word.",
        });
      continue;
    }
    // Seat notices belong to the player even while their body is stepped out.
    const ending = event.type === VISITOR_COMMONS ? gameEndingOf(event.payload) : undefined;
    const ownEnding = !watching && ending && gameEndingFor(ending, identity);
    if (ownEnding) {
      await emit(
        event.partitionSequence,
        { ...event, outcome: ownEnding.result === "win" ? "won" : "ended" },
        "game",
        {
          protocolVersion: 1,
          type: "perception",
          cursor: position(event.partitionSequence),
          resolverVersion: "visitor-game@1",
          reasonCode: "direct-target",
          modality: "social",
          simulationTime: event.simulationTime,
          spaceId,
          detailLevel: "full",
          description: gameNotice(ownEnding),
        },
      );
      continue;
    }
    const opening = event.type === VISITOR_COMMONS && turnOpening(event.payload);
    if (opening) {
      const open = at.games?.open.find((one) => one.gameId === opening.gameId);
      const game = visitors?.games?.find((one) => one.id === open?.game);
      const phase = open && game && gamePhase(game, open);
      const present = phase?.rule === "together" && phase.waitFor === "present";
      if (
        (opening.turn.holder || phase?.rule === "together") &&
        owesMove(at, opening.gameId, opening.turn, identity, present)
      )
        await emit(
          event.partitionSequence,
          { ...event, wait: turnKey(opening.gameId, opening.turn, present) },
          "turn",
          {
            protocolVersion: 1,
            type: "perception",
            cursor: position(event.partitionSequence),
            resolverVersion: "visitor-turn@1",
            reasonCode: "space-contents",
            modality: "sound",
            simulationTime: event.simulationTime,
            spaceId,
            detailLevel: "full",
            description: `It is your turn in ${game?.name ?? "your game"}.`,
          },
        );
      continue;
    }
    if (event.type === VISITOR_COMMONS || event.type === VISITOR_HOLDING) {
      const round = describeRound(event, visitors, at, identity);
      if (round) {
        await emit(
          event.partitionSequence,
          round.wait ? { ...event, wait: round.wait } : event,
          round.category,
          {
            protocolVersion: 1,
            type: "perception",
            cursor: position(event.partitionSequence),
            resolverVersion: "visitor-round@1",
            reasonCode: round.category === ROUND_ALONE ? "direct-target" : "space-contents",
            modality: "sound",
            simulationTime: event.simulationTime,
            spaceId,
            detailLevel: "full",
            description: round.text,
          },
        );
        continue;
      }
    }
    // A guest who left perceives nothing until they join again.
    if (request.after !== undefined && placeIn(at) === null && !ownVisit) continue;
    if ((request.notebook || request.mediaHistory) && !placeIn(at)) continue;
    // A tear has an ordinary visible act too. Its private notice never identifies an unseen holder.
    const use = event.type === VISITOR_USE ? (event.payload as VisitorUsePayload) : undefined;
    const erased =
      event.type === VISITOR_WITHDRAWN
        ? (event.payload as WithdrawnPayload)
        : use?.use === "tear" &&
            isBroughtArchetype(findEntity(entry.before.entities, use.targetId)?.archetypeId ?? "")
          ? { objectId: use.targetId, by: "tear" as const }
          : undefined;
    if (erased && (!lookReplay || claimed) && !watching && placeIn(at) && !media) {
      const { objectId, by } = erased;
      const holder = findEntity(entry.before.entities, objectId)?.heldBy;
      const sender = request.inputs
        ? listener?.mine.has(objectId)
        : claimed
          ? claimed.news.mine.has(objectId)
          : await unlessRefused(visitorBroughtItem(client, caller, visitorScope, objectId));
      if (sender || (holder?.kind === "persona" && holder.personaId === personaId)) {
        const description = sender
          ? {
              owner: "The world's owner deleted something you brought. It is gone.",
              world: "The file of something you brought was deleted. It is gone.",
              bringer: "You deleted something you brought. It is gone.",
              tear: "Something you brought was torn up. Its file and words are gone.",
            }[by]
          : "Something you held is gone: it was deleted.";
        await emit(event.partitionSequence, { eventId: event.eventId }, "withdrawal", {
          protocolVersion: 1,
          type: "perception",
          cursor: position(event.partitionSequence),
          resolverVersion: "visitor-withdrawal@1",
          reasonCode: "direct-target",
          modality: "system",
          simulationTime: event.simulationTime,
          spaceId,
          detailLevel: "full",
          description,
        });
      }
    }
    const anchor = { observerId, spaceId, ceiling: "full" } as const;
    const visitor = observerIn(at, heard !== undefined);
    const dark = visitor && visitorDark(visitor.policy, spaceId, at, visitor.senses);
    const seesChange = async (light: string | undefined) =>
      (!dark || !!light) &&
      (await sees()) &&
      (!policy ||
        perceivesVisitor(dark ? entry.before : at, policy, anchor, event.eventId, "sight"));
    const tellLight = (description: string) =>
      emit(event.partitionSequence, event, "light", {
        protocolVersion: 1,
        type: "perception",
        cursor: position(event.partitionSequence),
        resolverVersion: "visitor-light@1",
        reasonCode: "space-contents",
        modality: "sight",
        simulationTime: event.simulationTime,
        spaceId,
        detailLevel: "full",
        description: clipped(description),
      });
    let illumination: string | undefined;
    if (
      visitor &&
      !media &&
      !entering &&
      anchorIn(before) === spaceId &&
      (before.environment !== at.environment ||
        before.entities !== at.entities ||
        before.elements !== at.elements ||
        before.fastenings !== at.fastenings ||
        before.visitors !== at.visitors)
    ) {
      const prior = observerIn(before, heard !== undefined)!;
      const wasDark = visitorDark(prior.policy, spaceId, before, prior.senses);
      const words = dark ? "It is dark here now." : "Light reaches you now.";
      if (wasDark !== dark && (await seesChange(words))) {
        illumination = words;
        pendingLight = () => tellLight(words);
      }
    }
    if (event.type === VISITOR_WITHDRAWN) continue;
    /** Whether the reader sees a thing in `world`, carried in the open or lying in view. */
    const thingInSight = async (world: WorldState, objectId: string) => {
      if (!visitors || findEntity(world.entities, objectId)?.spaceId !== spaceId) return false;
      const observer = observerIn(world, heard !== undefined);
      if (observer && visitorDark(observer.policy, spaceId, world, observer.senses)) return false;
      if (!(await sees())) return false;
      if (policy && !perceivesVisitor(world, policy, anchor, event.eventId, "sight")) return false;
      const map = commonsVisitorMap(
        visitors,
        world.commons,
        personaId,
        world.simulationTime,
        spaceId,
      );
      const current = { state: world, possessions: await holdingsIn(world) };
      const seen = visitorInView(map, current, observer ?? "public", spaceId, undefined, true);
      return seen?.has(objectId) === true;
    };
    const behindCover = (world: WorldState, one: Holder) =>
      one.kind === "persona" &&
      !!world.visitors?.some(
        (body) =>
          body.personaId === one.personaId &&
          body.spaceId === spaceId &&
          screenedByCover(world, spaceId, body.coverId),
      );
    if (!media && visitors && entry.before.holdsFor !== at.holdsFor) {
      for (const { action, hold } of holdChanges(event, entry.before, at)) {
        const mine = visitorKey(hold.asker) === visitorKey(identity);
        const direct =
          !!placeIn(at) &&
          (mine || (!!hold.player && visitorKey(hold.player) === visitorKey(identity)));
        // Asking and refusing stay between the two. Whoever sees the thing change hands is told.
        if (
          !direct &&
          (!["accepted", "returned", "set-down"].includes(action) ||
            findEntity(at.entities, hold.objectId)?.spaceId !== spaceId ||
            behindCover(entry.before, hold.helper) ||
            !(await seesChange(undefined)))
        )
          continue;
        const asker = person(hold.asker.personaId, entry.before).name;
        const helping =
          hold.helper.kind === "persona"
            ? person(hold.helper.personaId, entry.before)
            : await shownThing(entry.before, visitor, hold.helper.objectId);
        const helper = subjectName(helping, "Someone");
        const held = await shownThing(entry.before, visitor, hold.objectId);
        const thing = handlingName(held);
        const description = {
          asked: mine
            ? `You ask ${handlingName(helping, "someone")} to hold ${thing}.`
            : `${asker} asks you to hold ${thing}. You can accept or decline.`,
          accepted: `${helper} is holding ${thing} for ${asker}.`,
          declined: `${helper} declines to hold ${thing} for ${asker}.`,
          withdrawn: `${asker} withdraws the request to hold ${thing}.`,
          returned: `${helper} gives ${thing} back to ${asker}.`,
          "set-down": `${subjectName(held, "Something")} is set down where ${handlingName(helping, "someone")} stands.`,
        }[action];
        await emit(event.partitionSequence, event, direct ? HOLDING_ALONE : "handling", {
          protocolVersion: 1,
          type: "perception",
          cursor: position(event.partitionSequence),
          resolverVersion: "visitor-hold@1",
          reasonCode: direct ? "direct-target" : "space-contents",
          modality: direct ? "social" : "sight",
          simulationTime: event.simulationTime,
          spaceId,
          detailLevel: "full",
          description: clipped(description),
        });
        if (!direct) continue;
        request.guestEvidence?.introduced?.(hold.asker.personaId);
        if (hold.helper.kind === "persona")
          request.guestEvidence?.introduced?.(hold.helper.personaId);
      }
    }
    if (request.notebook && !dark && (await sees())) request.notebook.stoodIn(spaceId);
    const saw = request.guestEvidence?.introduced;
    if (
      saw &&
      !dark &&
      placeIn(at) &&
      (await sees()) &&
      (!policy || perceivesVisitor(at, policy, anchor, event.eventId, "sight"))
    ) {
      for (const body of at.visitors ?? [])
        if (body.spaceId === spaceId && !screenedByCover(at, spaceId, body.coverId))
          saw(body.personaId);
    }
    const doer: WorldPersonaId | undefined = actingPersona;
    if ((handled || media) && visitors && doer) {
      const own =
        event.principalId === principalId &&
        doer === personaId &&
        event.attribution.worldMembershipId === worldMembershipId;

      if (media && own) {
        media.perceived(event);
        continue;
      }
      if (change && change.spaceId === spaceId) {
        const prior = observerIn(entry.before, heard !== undefined);
        const visible =
          own ||
          (!dark &&
            !(prior && visitorDark(prior.policy, spaceId, entry.before, prior.senses)) &&
            (await sees()) &&
            (!policy || perceivesVisitor(entry.before, policy, anchor, event.eventId, "sight")));
        if (visible) {
          const item =
            (await shownThing(at, visitor, change.id)) ??
            (await shownThing(entry.before, prior, change.id));
          const other = change.other ? await shownThing(at, visitor, change.other) : undefined;
          if (item && (!change.other || other)) {
            media?.perceived(event);
            const verb = own ? "You " + change.past : person(doer).name + " " + change.present;
            handled?.(event, item, verb, other);
          }
        }
        if (media || (event.type !== VISITOR_USE && event.type !== VISITOR_REFEREE)) continue;
      } else if (own && handled && (!dark || event.type === VISITOR_SENSE)) {
        noteHandling(event, visitors, visitor, handled);
      }
    }
    if (media && event.type !== VISITOR_MOBILITY) continue;
    if (visitors && visitor && entry.fuelSources.length) {
      // A guest pour is nested in commons. Resolve both it and a scheduled burn
      // against the flame and lid as they were at the start of this journal step.
      const prior = observerIn(before, heard !== undefined)!;
      for (const objectId of entry.fuelSources) {
        const lamp = findEntity(before.entities, objectId);
        const fuel = lamp?.resource;
        if (!lamp || !fuel?.quantity) continue;
        const next = findEntity(at.entities, objectId);
        const out = !next?.burning && !next?.resource?.quantity;
        const low = !fuel.lowReported && next?.resource?.lowReported;
        if (!out && !low) continue;
        const local = lamp.spaceId === spaceId;
        if (!local && !litFrom(visitors, spaceId, before)?.includes(lamp.spaceId)) continue;
        if (!burningSpaces(before, prior.senses, visitors, objectId).length) continue;
        const named =
          local &&
          !(secretElements ??= secretElementsOf(await factsOf())).has(objectId) &&
          identifiableItem(visitors, prior, objectId, true, false, lamp) &&
          (!policy ||
            hasFullDetail(
              senseSubject(before, policy, anchor, lamp, event.eventId, "sight"),
              observerId,
            ));
        // Light can reach this room without a view of its source. Resolve the
        // anonymous change at the observer's position before reporting it.
        if (!named && policy && !perceivesVisitor(before, policy, anchor, event.eventId, "sight"))
          continue;
        const description =
          named && fuel.lightNotices
            ? out
              ? fuel.lightNotices.out
              : fuel.lightNotices.low
            : out
              ? pendingLight && illumination
              : "The light grows dim.";
        if (description) {
          if (out) pendingLight = undefined;
          await tellLight(description);
        }
      }
    }
    if (event.type === "visitor.care") {
      // A recovery may move the player and extinguish the only light. Resolve sight at the fall.
      const { before } = entry;
      const actor = visitorOf(event.attribution);
      const fallen = visitorsOf(before).body(actor);
      if (
        !fallen?.spaceId ||
        visitorKey(actor) === visitorKey(identity) ||
        fallen.spaceId !== spaceId ||
        screenedByCover(before, spaceId, fallen.coverId) ||
        (event.payload as { action: { kind: string } }).action.kind !== "fatal" ||
        !(await sees())
      )
        continue;
      const prior = observerIn(before, heard !== undefined);
      if (prior && visitorDark(prior.policy, spaceId, before, prior.senses)) continue;
      if (policy && !perceivesVisitor(before, policy, anchor, event.eventId, "sight")) continue;
      await emit(
        event.partitionSequence,
        event,
        "fall",
        {
          protocolVersion: 1,
          type: "perception",
          cursor: position(event.partitionSequence),
          resolverVersion: "visitor-fall@1",
          reasonCode: "space-contents",
          modality: "sight",
          simulationTime: event.simulationTime,
          spaceId,
          detailLevel: "full",
          description: clipped(person(actor.personaId, before).name + " falls dead."),
        },
        { personId: actor.personaId, placeId: spaceId },
      );
      continue;
    }
    if (!media && visitors && entry.before.gifts !== at.gifts) {
      for (const { gift, describe } of giftChanges(event, entry.before, at)) {
        const { from, to, objectId } = gift;
        const involved = [from, to].some((p) => visitorKey(p) === visitorKey(identity));
        if (!involved && (spaceId !== gift.spaceId || !(await seesChange(undefined)))) continue;
        const giver = person(from.personaId, entry.before).name;
        const recipient = person(to.personaId, entry.before).name;
        const shown = await shownThing(
          entry.before,
          observerIn(entry.before, heard !== undefined),
          objectId,
        );
        const description = describe(giver, recipient, handlingName(shown));
        await emit(
          event.partitionSequence,
          event,
          "handling",
          {
            protocolVersion: 1,
            type: "perception",
            cursor: position(event.partitionSequence),
            resolverVersion: "visitor-gift@1",
            reasonCode: involved ? "direct-target" : "space-contents",
            modality: "sight",
            simulationTime: event.simulationTime,
            spaceId,
            detailLevel: "full",
            description: clipped(description),
            ...(shown && { targetId: shown.id }),
          },
          { personId: from.personaId, placeId: gift.spaceId },
        );
        if (involved) {
          request.guestEvidence?.introduced?.(from.personaId);
          request.guestEvidence?.introduced?.(to.personaId);
        }
      }
    }
    if (
      !media &&
      visitors &&
      actingPersona &&
      !(actingPersona === personaId && event.attribution.worldMembershipId === worldMembershipId) &&
      (friendFact(event.type === VISITOR_COMMONS ? event.payload : undefined) ||
        event.type === VISITOR_BROUGHT ||
        event.type === VISITOR_WRITTEN ||
        event.type === VISITOR_REPLIED)
    ) {
      const actor = visitorOf(event.attribution);
      const room = visitorsOf(entry.before).body(actor)?.spaceId;
      const placeName = (id: string, world: WorldState) => {
        const map = commonsVisitorMap(
          visitors,
          world.commons,
          personaId,
          world.simulationTime,
          spaceId,
        );
        const one = map.spaces.find((space) => space.id === id);
        return one ? sentenceName(one) : "a place";
      };
      const behavior = behaviorPolicyOf(resources.map(({ value }) => value));
      const shown = async (id: string) =>
        (await shownThing(at, visitor, id)) ?? shownThing(entry.before, visitor, id);
      const told =
        room &&
        (await describeFriendAct(event, entry.before, at, visitors, {
          self: personaId,
          actor: actingPersona,
          room,
          seen:
            room === spaceId &&
            !behindCover(entry.before, personaHolder(actingPersona)) &&
            (await seesChange(undefined)),
          shown,
          known(id) {
            const item = visitorItemById(visitors, id);
            return !item || !!knownVisitorItem(visitors, visitor, item);
          },
          person: (id) => person(id),
          place: placeName,
          plant: (plotId) => behavior?.plots?.entries.find(({ id }) => id === plotId)?.plantId,
          side: async (side) => {
            const item = await shown(side.objectId);
            return tradeSideWords(side, behavior, () => item && handlingName(item));
          },
        }));
      if (told && (!told.direct || placeIn(at))) {
        await emit(
          event.partitionSequence,
          event,
          "handling",
          {
            protocolVersion: 1,
            type: "perception",
            cursor: position(event.partitionSequence),
            resolverVersion: "visitor-handling@1",
            reasonCode: told.direct ? "direct-target" : "space-contents",
            modality: told.direct ? "social" : "sight",
            simulationTime: event.simulationTime,
            spaceId,
            detailLevel: "full",
            description: clipped(told.text),
            ...(told.targetId && { targetId: told.targetId }),
          },
          { personId: actingPersona, placeId: spaceId },
        );
        if (told.direct) request.guestEvidence?.introduced?.(actingPersona);
      }
    }
    const tellChange = (
      description: string,
      modality: "sight" | "sound" | "social",
      personId?: string,
      category?: "handling",
    ) =>
      emit(
        event.partitionSequence,
        event,
        category ??
          (modality === "sound" ? "footsteps" : modality === "social" ? "together" : "light"),
        {
          protocolVersion: 1,
          type: "perception",
          cursor: position(event.partitionSequence),
          resolverVersion: "visitor-transition@1",
          reasonCode: modality === "social" ? "direct-target" : "space-contents",
          modality,
          simulationTime: event.simulationTime,
          spaceId,
          detailLevel: "full",
          description,
        },
        personId ? { personId, placeId: spaceId } : undefined,
      );
    const seenPerson = (one: Holder) => {
      if (!standsIn(at, one, spaceId)) return false;
      const subject = one.kind === "character" ? findEntity(at.entities, one.objectId) : undefined;
      return (
        !policy ||
        hasFullDetail(senseSubject(at, policy, anchor, subject, event.eventId, "sight"), observerId)
      );
    };
    // Describe only the load in this worker's hands, in the room the observer sees.
    if (kernelEvent?.type === "character.arrived" && visitors) {
      const { objectId, spaceId: into, fromSpaceId } = kernelEvent.payload;
      const world = into === spaceId ? at : fromSpaceId === spaceId ? entry.before : undefined;
      const body = world && findEntity(world.entities, objectId);
      const id = body?.errand?.loadId;
      const pile = world && id ? findEntity(world.entities, id) : undefined;
      if (
        world &&
        body &&
        pile?.resource?.quantity &&
        (pile.containment?.containerId === objectId ||
          (pile.heldBy?.kind === "character" && pile.heldBy.objectId === objectId)) &&
        (await thingInSight(world, objectId)) &&
        (!policy ||
          hasFullDetail(
            senseSubject(world, policy, anchor, body, event.eventId, "sight"),
            observerId,
          ))
      ) {
        const who = await shownThing(world, visitor, objectId);
        const load = await shownThing(world, visitor, pile.objectId);
        if (who && load) {
          const amounts = behaviorPolicyOf(resources.map(({ value }) => value))?.amounts;
          const good = amounts?.kinds.find((k) => k.kind === pile.resource?.kind);
          const words = good
            ? pile.resource.quantity === 1
              ? good.one
              : good.many
            : handlingName(load);
          await tellChange(
            clipped(
              `${subjectName(who)} ${into === spaceId ? "comes in" : "leaves"} carrying ${words}.`,
            ),
            "sight",
            objectId,
            "handling",
          );
        }
      }
    }
    if (kernelEvent?.type === "resident.stepped" && kernelEvent.payload.gesture && visitors) {
      const { actorId, gesture } = kernelEvent.payload;
      if (seenPerson({ kind: "character", objectId: actorId }) && (await seesChange(undefined))) {
        const who = identifiableItem(visitors, visitor, actorId, true);
        const why = {
          inspect: "looks around for loose things on their rounds.",
          habit: "checks for loose things, pointing out where visitors keep leaving them.",
          reserved: "passes something by, signalling that it is waiting for a visitor to return.",
          "no-offer": "passes something by, unable to leave the intended trade in return.",
          "cannot-lift": "passes something by after trying unsuccessfully to pick it up.",
          swap: "shows they took one thing because they could leave another in exchange.",
        };
        await tellChange(
          clipped((who?.name ?? "Someone") + " " + why[gesture]),
          "sight",
          who?.id,
          "handling",
        );
      }
    }
    if (
      (entry.before.waySupport || at.waySupport || entry.before.lifts) &&
      (entry.before.waySupport !== at.waySupport || entry.before.lifts !== at.lifts)
    ) {
      const visible = await seesChange(undefined);
      const map = visitor?.policy ?? visitors;
      const fact =
        event.type === VISITOR_COMMONS
          ? parseWayFact((event.payload as { fact?: unknown }).fact)
          : undefined;
      const lines: Promise<void>[] = [];
      helpChanges(entry.before, at, fact, kernelEvent, {
        self: personaId,
        actor: actingPersona,
        visible: (one) => visible && seenPerson(one),
        name(one, initial) {
          if (one.kind === "persona" && one.personaId === personaId) return initial ? "You" : "you";
          const unseen = initial ? "Someone" : "someone";
          if (!visible) return unseen;
          if (one.kind === "persona") return person(one.personaId, entry.before).name;
          const shown = map && identifiableItem(map, visitor, one.objectId, true);
          return shown ? sentenceName(shown, initial) : unseen;
        },
        exit(one) {
          const room = map?.spaces.find((room) => room.id === one.spaceId);
          const way = room?.exits.find((way) => way.name === one.exit);
          return map &&
            room &&
            way &&
            ((visible && spaceId === one.spaceId) ||
              (visitor && remembersVisitorExit(map, visitor, room, way)))
            ? one.exit
            : "a way";
        },
        load: (id) => handlingName(map && identifiableItem(map, visitor, id, visible)),
        tell(description, direct, committed) {
          if (committed && visible)
            request.guestEvidence?.changed?.(description, [
              committed.kind === "persona"
                ? committed.personaId
                : map && identifiableItem(map, visitor, committed.objectId, true)?.id,
            ]);
          lines.push(
            emit(event.partitionSequence, event, "together", {
              protocolVersion: 1,
              type: "perception",
              cursor: position(event.partitionSequence),
              resolverVersion: "together@1",
              reasonCode: direct ? "direct-target" : "space-contents",
              modality: direct ? "social" : "sight",
              simulationTime: event.simulationTime,
              spaceId,
              detailLevel: "full",
              description,
            }),
          );
        },
      });
      await Promise.all(lines);
    }
    if (
      entry.before.lifts &&
      entry.before.lifts !== at.lifts &&
      kernelEvent?.type !== "lift.set-down"
    ) {
      for (const lift of entry.before.lifts) {
        if (
          !lift.up ||
          at.lifts?.some((l) => l.objectId === lift.objectId && l.up) ||
          (findEntity(at.entities, lift.objectId)?.spaceId !== spaceId &&
            !lift.bearers.some((one) => one.kind === "persona" && one.personaId === personaId))
        )
          continue;
        const room = findEntity(entry.before.entities, lift.objectId)?.spaceId;
        const left =
          room &&
          lift.bearers.find((one) => standsIn(entry.before, one, room) && !standsIn(at, one, room));
        const involved = lift.bearers.some(
          (one) => one.kind === "persona" && one.personaId === personaId,
        );
        const visible = await seesChange(undefined);
        if (!left || (!involved && !visible)) continue;
        const leaving = left.kind === "persona" && left.personaId === personaId;
        const who =
          left.kind === "persona"
            ? person(left.personaId, entry.before).name
            : subjectName(await shownThing(entry.before, visitor, left.objectId), "Someone");
        const load = visible && (await shownThing(entry.before, visitor, lift.objectId));
        await tellChange(
          `${leaving ? "You leave" : (visible ? who : "Someone") + " leaves"}, and ${load ? handlingName(load) : "the load"} is set down.`,
          involved ? "social" : "sight",
          visible && left.kind === "persona" ? left.personaId : undefined,
        );
      }
    }
    if (
      kernelEvent?.type === "character.arrived" ||
      kernelEvent?.type === "order.moved" ||
      (kernelEvent?.type === "social.promise-kept" && kernelEvent.payload.task)
    ) {
      const light = illumination;
      if (light) {
        const id =
          kernelEvent.type === "social.promise-kept"
            ? kernelEvent.payload.promisorId
            : kernelEvent.payload.objectId;
        const from = entry.before.entities.find((e) => e.objectId === id)?.spaceId;
        const to = at.entities.find((e) => e.objectId === id)?.spaceId;
        const who =
          (from === spaceId || to === spaceId) &&
          (await seesChange(light)) &&
          (await shownThing(at, visitor, id));
        pendingLight = undefined;
        await tellChange(
          who
            ? `${subjectName(who)} carries a light ${to === spaceId ? "in" : "away"}. ${light}`
            : light,
          "sight",
          who ? who.id : undefined,
        );
      }
    }
    if (kernelEvent?.type === "place.arrived" || kernelEvent?.type === "place.departed") {
      const light = illumination;
      if (light) {
        const incoming = kernelEvent.type === "place.arrived";
        const { cargo, player, objectId } = kernelEvent.payload;
        const room = incoming ? kernelEvent.payload.spaceId : kernelEvent.payload.fromSpaceId;
        const mover = incoming ? player?.as : cargo.visitor;
        if (mover?.personaId === personaId) continue;
        const visible = room === spaceId && (await seesChange(light));
        const who =
          visible &&
          (mover
            ? person(mover.personaId, incoming ? at : entry.before).name
            : objectId &&
              subjectName(await shownThing(incoming ? at : entry.before, visitor, objectId), ""));
        pendingLight = undefined;
        await tellChange(
          who ? `${who} carries a light ${incoming ? "in" : "away"}. ${light}` : light,
          "sight",
          who ? mover?.personaId : undefined,
        );
      }
    }
    if (event.type === VISITOR_USE && "restoration" in (event.payload as object)) {
      const { targetId, spaceId: where } = event.payload as VisitorUsePayload;
      if (where !== spaceId || dark || !visitors || !(await sees())) continue;
      if (policy && !perceivesVisitor(at, policy, anchor, event.eventId, "sight")) continue;
      const current = { state: at, possessions: await holdingsIn(at) };
      if (!visitorInView(visitors, current, visitor ?? "public", spaceId)?.has(targetId)) continue;
      const shown = await shownThing(at, visitor, targetId);
      if (shown)
        await emit(event.partitionSequence, event, "restore", {
          protocolVersion: 1,
          type: "perception",
          cursor: position(event.partitionSequence),
          resolverVersion: "visitor-restore@1",
          reasonCode: "space-contents",
          modality: "sight",
          simulationTime: event.simulationTime,
          spaceId,
          detailLevel: "full",
          targetId: shown.id,
          description: `${subjectName(shown)} was restored.`,
        });
      continue;
    }
    const claim = event.type === VISITOR_COMMONS ? claimedThing(event.payload) : undefined;
    const element = event.type === VISITOR_COMMONS ? contactOf(event.payload) : undefined;
    // Immediate results belong to the actor's receipt. Later exposures belong to
    // everyone present, including whoever first set the fire.
    const ownContact =
      element &&
      actingPersona === personaId &&
      event.attribution.worldMembershipId === worldMembershipId;
    if (visitors && !media && (boundary || (element && (!ownContact || handled)))) {
      const outcomes = elementOutcomes(before, at, element, boundary, exposure?.exposures);
      const light = element || outcomes.length ? illumination : undefined;
      let remainingLight = element && !ownContact ? light : undefined;
      if (remainingLight) pendingLight = undefined;
      let canSee: boolean | undefined;
      for (const result of outcomes) {
        const id = result.subject;
        const world = dark ? before : at;
        const thing = findEntity(world.entities, id);
        if (
          !thing ||
          thing.spaceId !== spaceId ||
          thing.containment?.containerId ||
          (thing.lifecycle && thing.lifecycle.status !== "active")
        )
          continue;
        secretElements ??= secretElementsOf(await factsOf());
        if (
          secretElements.has(id) ||
          (element && secretElements.has(element.objectId)) ||
          thing.damage?.piece?.secret.includes("material")
        )
          continue;
        const reaches = (mode: "sight" | "sound") =>
          !policy ||
          hasFullDetail(
            senseSubject(world, policy, anchor, thing, event.eventId, mode),
            observerId,
          );
        canSee ??= await seesChange(light);
        const visible = !result.touchOnly && canSee && reaches("sight");
        const touching =
          !visible &&
          boundary &&
          !watching &&
          result.touch &&
          thing.heldBy?.kind === "persona" &&
          thing.heldBy.personaId === personaId &&
          (await bodySensesOf()).includes("touch");
        const item = (visible || touching) && (await shownThing(world, visitor, id, true));
        if (ownContact && element) {
          if (item && result.flame !== undefined)
            handled?.(event, item, result.flame ? "You lit" : "You put out");
          continue;
        }
        const who = element && actingPersona && item ? person(actingPersona) : undefined;
        const name = (initial?: boolean) =>
          initial ? subjectName(item || undefined) : handlingName(item || undefined);
        const description = item
          ? touching && result.touch
            ? result.touch(name)
            : who && result.flame !== undefined
              ? `${who.name} ${result.flame ? "lights" : "puts out"} ${name()}.`
              : result.words(name)
          : result.splash && (await bodySensesOf()).includes("hearing") && reaches("sound")
            ? "You hear a splash."
            : undefined;
        if (!description) continue;
        const words = item && remainingLight ? description + " " + remainingLight : description;
        if (item) {
          remainingLight = undefined;
          request.guestEvidence?.changed?.(words, [item.id]);
        }
        await emit(
          event.partitionSequence,
          event,
          element ? "handling" : "elements",
          {
            protocolVersion: 1,
            type: "perception",
            cursor: position(event.partitionSequence),
            resolverVersion: RESOLVER_VERSION,
            reasonCode: "space-contents",
            modality: item ? (touching ? "touch" : "sight") : "sound",
            simulationTime: event.simulationTime,
            spaceId,
            detailLevel: "full",
            description: clipped(words),
            ...(item && { targetId: item.id }),
          },
          who && actingPersona ? { personId: actingPersona, placeId: spaceId } : undefined,
        );
      }
      if (remainingLight)
        await emit(event.partitionSequence, event, "handling", {
          protocolVersion: 1,
          type: "perception",
          cursor: position(event.partitionSequence),
          resolverVersion: RESOLVER_VERSION,
          reasonCode: "space-contents",
          modality: "sight",
          simulationTime: event.simulationTime,
          spaceId,
          detailLevel: "full",
          description: remainingLight,
        });
    }
    if (
      event.type === VISITOR_MOBILITY ||
      event.type === VISITOR_SENSE ||
      claim ||
      event.type === VISITOR_FASTENING ||
      event.type === VISITOR_REFEREE ||
      event.type === VISITOR_USE
    ) {
      // Sight can identify the latch. Hearing is a separate decision at the event cut.
      const door = doorChange(event);
      const audible =
        door &&
        !media &&
        actingPersona &&
        actingPersona !== personaId &&
        before.visitors?.some((v) => v.personaId === actingPersona && v.spaceId === spaceId) &&
        (await bodySensesOf()).includes("hearing") &&
        (!policy || perceivesVisitor(at, policy, anchor, event.eventId, "sound"));
      const anonymousLatch = () => {
        const target = visitors && unseenDoorTarget(event, visitors, spaceId);
        return anonymousDoor(door, target);
      };
      const projectHandling = async () => {
        const actor = actingPersona;
        if (!visitors || !actor || !(await sees())) return;
        const skipOwnAct =
          actor === personaId &&
          event.attribution.worldMembershipId === worldMembershipId &&
          !(
            (event.type === VISITOR_USE || event.type === VISITOR_MOBILITY) &&
            (event.payload as { damage?: unknown }).damage
          ) &&
          !askedResident(event);
        // The actor's notebook also records what moved on their side of the way.
        if (skipOwnAct && !(handled && event.type === VISITOR_FASTENING)) return;
        if (claim) {
          const thing = at.entities.find(({ objectId }) => objectId === claim);
          if (!thing || thing.spaceId !== spaceId || dark) return;
          if (
            policy &&
            !hasFullDetail(
              senseSubject(at, policy, anchor, thing, event.eventId, "sight"),
              observerId,
            )
          )
            return;
          const item = visitorItemById(visitors, claim);
          if (item && !knownVisitorItem(visitors, visitor, item)) return;
        }
        const light = illumination;
        const visible = await seesChange(light);
        const show = async (id: string) =>
          (await shownThing(at, visitor, id)) ?? shownThing(entry.before, visitor, id);
        // Only the side with the brace sees it shift. A crash through a way
        // doesn't identify the person on the other side.
        if (visible && event.type === VISITOR_FASTENING) {
          const { displaced } = event.payload as FasteningPayload;
          for (const id of displaced ?? []) {
            if (findEntity(entry.before.entities, id)?.spaceId !== spaceId) continue;
            const item = await show(id);
            if (!item) continue;
            const description = `${subjectName(item)} shifts aside as the way is forced open.`;
            request.guestEvidence?.changed?.(description, [item.id]);
            await emit(event.partitionSequence, event, "handling", {
              protocolVersion: 1,
              type: "perception",
              cursor: position(event.partitionSequence),
              resolverVersion: "visitor-handling@1",
              reasonCode: "space-contents",
              modality: "sight",
              simulationTime: event.simulationTime,
              spaceId,
              detailLevel: "full",
              description,
              targetId: item.id,
            });
          }
        }
        if (skipOwnAct) return;
        const act =
          visible &&
          (await describeHandling(
            event,
            actor,
            spaceId,
            at,
            entry.before,
            visitors,
            show,
            (id) => person(id),
            !!light,
            claim,
          ));
        if (!act && !light) return;
        if (media) {
          if (act && act.targetId) media.perceived(event);
          return;
        }
        if (act && event.type === VISITOR_MOBILITY)
          act.text += await visibleDamage((event.payload as MobilityPayload).damage, spaceId, show);
        if (light) pendingLight = undefined;
        const description = clipped(act ? act.text + (light ? " " + light : "") : light!);
        if (act) {
          const takes =
            event.type === VISITOR_MOBILITY &&
            (event.payload as MobilityPayload).action.kind === "pickup";
          request.guestEvidence?.changed?.(description, [
            act.targetId,
            act.related,
            takes ? (act.resident ?? actor) : undefined,
          ]);
        }
        await emit(
          event.partitionSequence,
          event,
          act ? "handling" : "light",
          {
            protocolVersion: 1,
            type: "perception",
            cursor: position(event.partitionSequence),
            resolverVersion:
              audible && act && door
                ? act.targetId || act.exit
                  ? doorResolvers[door]
                  : anonymousLatch()
                : "visitor-handling@1",
            reasonCode: "space-contents",
            modality: "sight",
            simulationTime: event.simulationTime,
            spaceId,
            detailLevel: "full",
            description,
            ...(act && act.targetId && { targetId: act.targetId }),
            ...(audible && act && act.exit && { targetId: act.exit }),
          },
          act ? { personId: act.resident ?? actor, placeId: spaceId } : undefined,
        );
        return !!act;
      };
      // Thing history already recorded the break. Still project its physical notices below.
      const described = !change && (await projectHandling());
      if (audible && !described && !change && door !== "force") {
        await emit(event.partitionSequence, event, "sound", {
          protocolVersion: 1,
          type: "perception",
          cursor: position(event.partitionSequence),
          resolverVersion: anonymousLatch(),
          reasonCode: "space-contents",
          modality: "sound",
          simulationTime: event.simulationTime,
          spaceId,
          detailLevel: "full",
          description: "You hear a latch move.",
        });
      }
      if (described && event.type === VISITOR_USE) continue;
      if (
        event.type !== VISITOR_USE &&
        event.type !== VISITOR_FASTENING &&
        event.type !== VISITOR_REFEREE
      )
        continue;
    }
    if (event.type === "VisitorSpeech") {
      const speech = decodeVisitorSpeech(event);
      const { kind, text, speakerActorId } = speech;
      if (speakerActorId !== undefined) {
        // Its principal is the visitor it answered, who hears it as anyone here does.
        if (
          speech.spaceId !== spaceId ||
          (policy && !hearsResident(at, policy, anchor, speakerActorId, event.eventId))
        )
          continue;
        const speaker = visitors?.entities.find(({ id }) => id === speakerActorId);
        const name = speaker?.name;
        const cursor = position(event.partitionSequence);
        request.onResidentSpeech?.(cursor, speakerActorId, text);
        await emit(
          event.partitionSequence,
          event,
          kind,
          {
            protocolVersion: 1,
            type: "perception",
            cursor,
            resolverVersion: "visitor-speech@1",
            reasonCode: "space-contents",
            modality: "sound",
            simulationTime: event.simulationTime,
            spaceId,
            detailLevel: "full",
            description: `${subjectName(speaker, "Someone here")} says: ${JSON.stringify(text)}`,
            actorId: speakerActorId,
          },
          undefined,
          {
            id: speakerActorId,
            name: name ?? "Someone here",
            ...(speaker && nameReading(speaker)),
            text,
            ...(speech.sources && { sources: speech.sources }),
          },
        );
        continue;
      }
      const speakerPersonaId: WorldPersonaId | undefined = actingPersona;
      if (
        request.after !== undefined &&
        event.principalId === principalId &&
        speakerPersonaId === personaId &&
        event.attribution.worldMembershipId === worldMembershipId
      ) {
        continue;
      }
      if (!speakerPersonaId) continue;
      if (!visitorSpeechAt(speech, spaceId, identity)) {
        if (
          kind !== "whisper" ||
          speech.spaceId !== spaceId ||
          dark ||
          speakerPersonaId === personaId ||
          (policy && !perceivesVisitor(at, policy, anchor, event.eventId, "sight"))
        )
          continue;
        const recipient = speech.recipientPersonaId;
        const item =
          visitors && speech.recipientActorId && visitorItemById(visitors, speech.recipientActorId);
        const name = recipient
          ? person(recipient).name
          : item && handlingName(visitorItem(visitors!, visitor, item, true), "");
        if (!name) continue;
        await emit(
          event.partitionSequence,
          event,
          "gesture",
          {
            protocolVersion: 1,
            type: "perception",
            cursor: position(event.partitionSequence),
            resolverVersion: "visitor-speech@1",
            reasonCode: "space-contents",
            modality: "sight",
            simulationTime: event.simulationTime,
            spaceId,
            detailLevel: "full",
            description: `${person(speakerPersonaId).name} whispers to ${name}.`,
          },
          { personId: speakerPersonaId, placeId: spaceId },
          undefined,
          recipient
            ? [{ kind: "persona", personaId: recipient }]
            : speech.recipientActorId
              ? [{ kind: "character", objectId: speech.recipientActorId }]
              : undefined,
        );
        continue;
      }
      if (
        event.principalId &&
        (await mutedAuthors()).has(event.principalId) &&
        !(await request.guestEvidence?.heardBeforeMute?.(event.eventId))
      )
        continue;
      const modality = kind === "emote" ? "sight" : "sound";
      if (dark && modality === "sight") continue;
      if (
        kind !== "whisper" &&
        policy &&
        !perceivesVisitor(at, policy, anchor, event.eventId, modality)
      )
        continue;
      await emit(
        event.partitionSequence,
        { ...event, residentSpeaker: residentPlayer(visitors, event.attribution) },
        kind,
        {
          protocolVersion: 1,
          type: "perception",
          cursor: position(event.partitionSequence),
          resolverVersion: "visitor-speech@1",
          reasonCode: kind === "whisper" ? "direct-target" : "space-contents",
          modality,
          simulationTime: event.simulationTime,
          spaceId,
          detailLevel: "full",
          description: speechDescriptions[kind],
          speech: { kind, speakerPersonaId, text },
        },
      );
      continue;
    }
    if (event.type === CLOCK_POLICY_CHANGED) {
      // Everyone in the place is told of a change of its time, whatever their senses reach.
      const { clockPolicy } = event.payload as { clockPolicy: CanonicalNode };
      const speed = placeSpeedPercent(decodeTimelineClockPolicy(decodeCanonicalNode(clockPolicy)));
      await emit(event.partitionSequence, event, "pace", {
        protocolVersion: 1,
        type: "perception",
        cursor: position(event.partitionSequence),
        resolverVersion: "place-pace@1",
        reasonCode: "space-contents",
        modality: "sound",
        simulationTime: event.simulationTime,
        spaceId,
        detailLevel: "full",
        description: placeSpeedWords(speed) ?? "Time here runs at its usual speed again.",
      });
      continue;
    }
    if (boundary || (event.type === VISITOR_COMMONS && heldToHeat(event.payload) !== undefined))
      continue;
    // A thing called back across places leaves one of them and arrives in the other.
    const crossed =
      kernelEvent?.type === "place.departed" && kernelEvent.payload.recall
        ? kernelEvent.payload.objectId
        : kernelEvent?.type === "place.arrived" && !kernelEvent.payload.player
          ? kernelEvent.payload.objectId
          : undefined;
    const arrived = crossed && findEntity(at.entities, crossed);
    // What came home has no last bearer; whatever else arrives was not called back.
    const recalled =
      arrived && (!arrived.carriage || arrived.carriage.last || isCharacter(arrived))
        ? undefined
        : crossed;
    if (event.type === VISITOR_COMMONS || recalled) {
      const recall = recalled
        ? { objectId: recalled }
        : recallFactOf((event.payload as { fact?: unknown }).fact);
      if (recall) {
        if (
          actingPersona === personaId &&
          event.attribution.worldMembershipId === worldMembershipId
        )
          continue;
        let root = findEntity(before.entities, recall.objectId);
        const local = root?.spaceId === spaceId;
        while (root?.containment?.containerId)
          root = findEntity(before.entities, root.containment.containerId);
        const holder = root?.heldBy;
        const held = local && holder?.kind === "persona" && holder.personaId === personaId;
        const left = !held && (await thingInSight(before, recall.objectId));
        if (!held && !left && !(await thingInSight(at, recall.objectId))) continue;
        const item = await shownThing(held || left ? before : at, visitor, recall.objectId);
        // Nobody is told of a thing they have yet to find.
        if (!held && !item) continue;
        const caller =
          actingPersona && !behindCover(at, personaHolder(actingPersona))
            ? person(actingPersona).name
            : "Someone";
        const description = `${caller} called back ${handlingName(item, "something you held")}.`;
        if (!held) request.guestEvidence?.changed?.(description, [item?.id]);
        await emit(event.partitionSequence, event, "handling", {
          protocolVersion: 1,
          type: "perception",
          cursor: position(event.partitionSequence),
          resolverVersion: "visitor-handling@1",
          reasonCode: held ? "direct-target" : "space-contents",
          modality: held ? "social" : "sight",
          simulationTime: event.simulationTime,
          spaceId,
          detailLevel: "full",
          description,
          ...(item && { targetId: item.id }),
        });
        continue;
      }
      // Other witnesses hear only the local announcement.
      const clash = clashOf(event.payload);
      const description =
        clash?.spaceId === spaceId
          ? clash.says
          : ending?.spaces.includes(spaceId)
            ? ending.says
            : undefined;
      if (!description) continue;
      // A clash can also be seen where the sound does not reach.
      const heard = !policy || perceivesVisitor(at, policy, anchor, event.eventId, "sound");
      if (
        !heard &&
        (!clash || dark || !perceivesVisitor(at, policy, anchor, event.eventId, "sight"))
      )
        continue;
      await emit(event.partitionSequence, event, clash ? "clash" : "game", {
        protocolVersion: 1,
        type: "perception",
        cursor: position(event.partitionSequence),
        resolverVersion: clash ? "visitor-clash@1" : "visitor-game@1",
        reasonCode: "space-contents",
        modality: heard ? "sound" : "sight",
        simulationTime: event.simulationTime,
        spaceId,
        detailLevel: "full",
        description,
      });
      continue;
    }
    if (event.type === VISITOR_HOLDING) {
      const told = describeHolding(at, event.payload, identity, spaceId, visitors);
      // A shared guest is told of their own act by its answer.
      if (!told || (told.own && request.after !== undefined)) continue;
      // Whoever is dealt, shown or passed a piece has it in hand, whatever the light.
      if (!told.alone) {
        if (dark && told.modality === "sight") continue;
        if (policy && !perceivesVisitor(at, policy, anchor, event.eventId, told.modality)) continue;
      }
      await emit(
        event.partitionSequence,
        event,
        told.alone ? HOLDING_ALONE : HOLDING,
        {
          protocolVersion: 1,
          type: "perception",
          cursor: position(event.partitionSequence),
          resolverVersion: "visitor-holding@1",
          reasonCode: told.alone ? "direct-target" : "space-contents",
          modality: told.modality,
          simulationTime: event.simulationTime,
          spaceId,
          detailLevel: "full",
          description: told.text,
        },
        undefined,
        undefined,
        told.people,
      );
      continue;
    }
    if (event.type === VISITOR_MEDIA) {
      // The media caption carries no speech or participants for recognition.
      if (lookReplay && !claimed) continue;
      const mediaRows = claimed?.news.media ?? request.stay?.media;
      const fresh = mediaRows?.get(event.eventId);
      if (mediaRows && !fresh) continue;
      // The player perceives it too, a shared guest included: the receipt carries only the kind.
      const played = decodeVisitorMedia(event);
      const { objectId, kind, assetId, mediaId, spaceId: playedAt } = played;
      if (playedAt !== spaceId) continue;
      const modality = mediaModality(kind);
      const inTheDark = mediaId !== undefined && !broughtNeedsLight(visitors?.bringing, "photo");
      if (dark && modality === "sight" && !inTheDark) continue;
      if (policy && !perceivesVisitor(at, policy, anchor, event.eventId, modality)) continue;
      // A brought thing's words are someone else's: quoted, and gone once they were erased.
      const brought =
        mediaId === undefined
          ? undefined
          : fresh
            ? (fresh.words ?? undefined)
            : await broughtMediaWords(client, authorization, scope, event.eventId);
      if (mediaId !== undefined && brought === undefined) continue;
      // The author's words stay in the pack, but nobody is told them once the thing was torn up.
      if (!fresh && mediaId === undefined) {
        torn ??= await tornThings(client, authorization, scope);
        if (torn.has(objectId)) continue;
      }
      const text = brought === undefined ? played.text! : perceivedWords(brought);
      const map = visitors ?? visitor?.policy;
      // An observer may hear every word. Only the player who can still open this play
      // can identify its asset, even when the client has its own copy.
      const medium = MEDIUM_KINDS[kind];
      const granted = context.roles.some((role) => role === "world-guest")
        ? visitors?.guestMedia
        : context.facts.media;
      const opening =
        assetId &&
        !watching &&
        context.grants.some((grant) => grant === OBSERVE_GRANT) &&
        event.principalId === principalId &&
        visitors?.allowedMedia?.includes(medium) &&
        granted?.includes(medium)
          ? fresh
            ? { assetId, late: fresh.late }
            : await openedMedia(
                client,
                authorization,
                scope,
                event.eventId,
                OPEN_WITHIN_S,
                undefined,
              )
          : undefined;
      const item = map?.entities.find(({ id }) => id === objectId);
      // Name the object only as this listener's senses show it; the words reach them regardless.
      const shown = map && item ? visitorItem(map, visitor, item, !dark)?.id : objectId;
      const presenter =
        actingPersona && actingPersona !== personaId && (await seesChange(undefined))
          ? person(actingPersona).name
          : undefined;
      const caption = presenter
        ? `${presenter} ${kind === "photograph" ? "shows a photograph" : kind === "film" ? "plays a film" : "plays a recording"}:`
        : mediaCaptions[kind];
      await emit(event.partitionSequence, event, brought === undefined ? "media" : "brought", {
        protocolVersion: 1,
        type: "perception",
        cursor: position(event.partitionSequence),
        resolverVersion: "visitor-media@1",
        reasonCode: "space-contents",
        modality,
        simulationTime: event.simulationTime,
        spaceId,
        detailLevel: "full",
        description: clipped(`${caption} ${brought === undefined ? text : quotation(text)}`),
        ...(shown === undefined ? {} : { targetId: shown }),
        media: {
          kind,
          text,
          ...(opening?.assetId && !opening.late && { assetId: opening.assetId }),
        },
      });
      continue;
    }
    if (event.type === VISITOR_SOUND) {
      const makerId: WorldPersonaId | undefined = actingPersona;
      if (!makerId) continue;
      // A shared guest is told of its own sound by the act's answer.
      if (
        request.after !== undefined &&
        event.principalId === principalId &&
        makerId === personaId &&
        event.attribution.worldMembershipId === worldMembershipId
      )
        continue;
      const sound = decodeVisitorSound(event);
      if (sound.forcing && !(await bodySensesOf()).includes("hearing")) continue;
      const heard = describeSound(sound, makerId, person(makerId).name, event.eventId, {
        state: at,
        policy,
        anchor,
        listenerId: personaId,
        visitors,
        visitor,
        dark: dark === true,
      });
      if (!heard) continue;
      const far = "far" in heard;
      await emit(
        event.partitionSequence,
        event,
        "sound",
        {
          protocolVersion: 1,
          type: "perception",
          cursor: position(event.partitionSequence),
          // A visible local force already sounded with the handling. A crash alone
          // says nothing about the target or whether it gave way.
          resolverVersion:
            sound.forcing && makerId !== personaId && (far || !(await seesChange(undefined)))
              ? anonymousDoor("force", sound.doorTarget)
              : "visitor-sound@1",
          reasonCode: far ? "nearby-peer" : "space-contents",
          modality: "sound",
          simulationTime: event.simulationTime,
          spaceId,
          detailLevel: far ? "reduced" : "full",
          description: heard.text,
        },
        "maker" in heard ? { personId: heard.maker, placeId: spaceId } : undefined,
      );
      continue;
    }
    if (event.type === VISITOR_EXAMINED) {
      const lookerId: WorldPersonaId | undefined = actingPersona;
      const { objectId, spaceId: lookedAt } = decodeVisitorExamined(event);
      // Whoever looked is told by the act's own answer, and nobody sees it done in the dark.
      if (!lookerId || lookerId === personaId || lookedAt !== spaceId || dark) continue;
      if (policy && !perceivesVisitor(at, policy, anchor, event.eventId, "sight")) continue;
      const shown = await shownThing(at, visitor, objectId);
      await emit(
        event.partitionSequence,
        event,
        "examine",
        {
          protocolVersion: 1,
          type: "perception",
          cursor: position(event.partitionSequence),
          resolverVersion: "visitor-examined@1",
          reasonCode: "space-contents",
          modality: "sight",
          simulationTime: event.simulationTime,
          spaceId,
          detailLevel: "full",
          description: `${person(lookerId).name} looks closely at ${handlingName(shown)}.`,
          ...(shown && { targetId: shown.id }),
        },
        { personId: lookerId, placeId: spaceId },
      );
      continue;
    }
    if (event.type === VISITOR_TRANSITION) {
      if (ownVisit) {
        if (request.notebook) {
          // As their own look tells it, which knows what a body in this world senses.
          const policy = visitors && { ...visitors, bodySenses: await bodySensesOf() };
          const map =
            policy &&
            commonsVisitorMap(
              policy,
              at.commons && visibleCommons(at.commons, await mutedAuthors()),
              personaId,
              at.simulationTime,
              spaceId,
            );
          const held = await holdingsIn(at);
          const room = describeRoom(
            at,
            spaceId,
            map &&
              (await withGameWritings(client, authorization, scope, map, spaceId, {
                room: spaceId,
                words: request.notebook.writings.get(spaceId) ?? [],
              })),
            held,
            undefined,
            visitor,
          );
          if (room) request.notebook.arrived(event, room, await sees());
        }
      } else if (event.attribution.personaId) {
        const visit = decodeVisitorTransition(event);
        // The fall above is the only observable event at a remote wake's origin.
        if (visit.kind === "moved" && visit.crossing === "departs" && !visit.exit) continue;
        const action =
          placeAfter(visit) === spaceId
            ? visit.kind === "joined"
              ? "joined"
              : "moved into"
            : placeBefore(visit) === spaceId
              ? "left"
              : undefined;
        const visible =
          action &&
          !dark &&
          (await sees()) &&
          (!policy || perceivesVisitor(at, policy, anchor, event.eventId, "sight"));
        const footsteps =
          visit.kind === "moved" &&
          visit.laden &&
          (await bodySensesOf()).includes("hearing") &&
          (action
            ? !policy || perceivesVisitor(at, policy, anchor, event.eventId, "sound")
            : visitors &&
              placeAfter(visit) &&
              hearsBeyond(
                at,
                visitors,
                policy,
                anchor,
                visit.spaceId,
                event.attribution.personaId,
                "footsteps",
              ));
        if (footsteps && (!visible || request.after === undefined)) {
          await emit(event.partitionSequence, event, "footsteps", {
            protocolVersion: 1,
            type: "perception",
            cursor: position(event.partitionSequence),
            resolverVersion: "visitor-transition@1",
            reasonCode: "space-contents",
            modality: "sound",
            simulationTime: event.simulationTime,
            spaceId,
            detailLevel: "full",
            description: action ? "You hear heavy footsteps." : "You hear heavy footsteps nearby.",
          });
        }
        if (action && visible && (request.after !== undefined || request.onVisibleTransition)) {
          request.onVisibleTransition?.(
            position(event.partitionSequence),
            event.attribution.personaId,
            action !== "left",
          );
          if (request.after === undefined) continue;
          // Named as look names people and places; the ids travel only as the subject.
          const moverName = person(event.attribution.personaId).name;
          const place = (
            visitors &&
            commonsVisitorMap(visitors, at.commons, personaId, at.simulationTime, spaceId)
          )?.spaces.find(({ id }) => id === spaceId);
          const placeless = { joined: "joined", "moved into": "arrived", left: "left" }[action];
          const subject = { personId: event.attribution.personaId, placeId: spaceId };
          const description =
            (place
              ? `${moverName} ${action} ${sentenceName(place)}.`
              : `${moverName} ${placeless}.`) + (footsteps ? " You hear heavy footsteps." : "");
          if (action === "left") request.guestEvidence?.changed?.(description, [subject.personId]);
          await emit(
            event.partitionSequence,
            event,
            visit.kind === "joined" ? "join" : "movement",
            {
              protocolVersion: 1,
              type: "perception",
              cursor: position(event.partitionSequence),
              resolverVersion: "visitor-transition@1",
              reasonCode: "space-contents",
              modality: "sight",
              simulationTime: event.simulationTime,
              spaceId,
              detailLevel: "full",
              description,
            },
            subject,
          );
        }
      }
      continue;
    }
    if (kernelEvent?.type === "exchange.ended") {
      const { payload } = kernelEvent;
      if (payload.by !== "character" || payload.personaId !== personaId) continue;
      // Whoever it was talking with is told why, whatever their senses would show of its going.
      const talker = visitors?.entities.find(({ id }) => id === payload.actorId);
      await emit(event.partitionSequence, event, "exchange", {
        protocolVersion: 1,
        type: "perception",
        cursor: position(event.partitionSequence),
        resolverVersion: "exchange@1",
        reasonCode: "direct-target",
        modality: "social",
        simulationTime: event.simulationTime,
        spaceId,
        detailLevel: "full",
        description: `${subjectName(talker, "Someone here")} breaks off your talk: ${quotation(payload.reason)}`,
        actorId: payload.actorId,
      });
      continue;
    }
    if (request.notebook && visitors && kernelEvent?.type === "order.reported") {
      // Whoever gave the order hears it from whoever brings it, or reads it in a letter.
      const { orderId } = kernelEvent.payload;
      const order = at.orders?.find((one) => one.orderId === orderId);
      if (order?.personaId !== personaId) continue;
      const { characterId, carrierId, word } = order;
      const tellerId = word === "letter" ? characterId : carrierId;
      const teller = visitors.entities.find(({ id }) => id === tellerId);
      const text = orderReport(
        commonsVisitorMap(visitors, at.commons, personaId, at.simulationTime, spaceId),
        order,
      );
      await emit(
        event.partitionSequence,
        event,
        "order",
        {
          protocolVersion: 1,
          type: "perception",
          cursor: position(event.partitionSequence),
          resolverVersion: "order@1",
          reasonCode: "direct-target",
          modality: "social",
          simulationTime: event.simulationTime,
          spaceId,
          detailLevel: "full",
          description: text,
          actorId: tellerId,
        },
        undefined,
        {
          id: tellerId,
          name: teller?.name ?? "Someone here",
          ...(teller && nameReading(teller)),
          text,
        },
        [characterHolder(carrierId), characterHolder(characterId)],
      );
      continue;
    }
    if (isTogether(kernelEvent)) {
      // A helper acting by standing agreement receives no command receipt.
      const standing =
        kernelEvent.type === "lift.raised" &&
        entry.before.visitors?.find((body) => visitorKey(body) === visitorKey(identity))?.standing;
      const agreedAhead =
        standing && "instruction" in standing && standing.instruction.kind === "lift";
      // A guest's receipt describes its own act, but strips the physical notices.
      if (
        request.after !== undefined &&
        !request.notebook &&
        event.principalId === principalId &&
        event.attribution.personaId === personaId &&
        event.attribution.worldMembershipId === worldMembershipId &&
        !agreedAhead &&
        kernelEvent.type !== "lift.set-down"
      )
        continue;
      const carry = kernelEvent.type === "lift.carried" ? kernelEvent.payload : undefined;
      const light = carry ? illumination : undefined;
      if (light) pendingLight = undefined;
      if (carry && (await bodySensesOf()).includes("hearing")) {
        const local = spaceId === carry.fromSpaceId || spaceId === carry.spaceId;
        const heardSteps = local
          ? !policy || perceivesVisitor(at, policy, anchor, event.eventId, "sound")
          : visitors &&
            carry.by.kind === "persona" &&
            hearsBeyond(
              at,
              visitors,
              policy,
              anchor,
              carry.spaceId,
              carry.by.personaId,
              "footsteps",
            );
        if (heardSteps)
          await tellChange(
            local ? "You hear heavy footsteps." : "You hear heavy footsteps nearby.",
            "sound",
          );
      }
      const map = visitors ?? visitor?.policy;
      const shown = (id: string) => {
        const item = map?.entities.find((one) => one.id === id);
        return item && visitorItem(map!, visitor, item, !dark || !!light);
      };
      const answer = kernelEvent.type === "lift.answered" ? kernelEvent.payload : undefined;
      const priorLift =
        answer && entry.before.lifts?.find((one) => one.objectId === answer.objectId);
      const invitedBy = priorLift && answer && invitation(priorLift, answer.person)?.by;
      const knownPeople = await seesChange(light);
      const unknown =
        "objectId" in kernelEvent.payload &&
        kernelEvent.type.startsWith("lift.") &&
        (!map ||
          !identifiableItem(
            map,
            visitor,
            kernelEvent.payload.objectId,
            // A load that is itself the light is seen as it leaves the dark behind it.
            (!dark || !!light) && (await sees()),
          ));
      const line = describeTogether(kernelEvent, {
        visible: seenPerson,
        invitedBy,
        player: (id) => (knownPeople ? person(id).name : "Someone"),
        personaId,
        spaceId,
        nameOf(id, initial) {
          if (unknown && "objectId" in kernelEvent.payload && id === kernelEvent.payload.objectId)
            return undefined;
          const item = shown(id);
          return item && sentenceName(item, initial);
        },
        knowHow: (id) => map?.knowHow?.find((one) => one.id === id)?.name,
        here: (id) => at.entities.some((one) => one.objectId === id && one.spaceId === spaceId),
      });
      if (!line) {
        if (light) await tellChange(light, "sight");
        continue;
      }
      const { text, modality, people } = line;
      const bears =
        "bearers" in kernelEvent.payload &&
        kernelEvent.payload.bearers.some(
          (one) => one.kind === "persona" && one.personaId === personaId,
        );
      // Whoever has a hand on it knows of it in the dark too.
      if (modality === "sight" && !bears && !(await seesChange(light))) {
        if (light) await tellChange(light, "sight");
        continue;
      }
      const objectId = "objectId" in kernelEvent.payload ? kernelEvent.payload.objectId : undefined;
      const targetId = !unknown && objectId && (map ? shown(objectId)?.id : objectId);
      if (
        !bears &&
        modality === "sight" &&
        (carry || kernelEvent.type === "lift.raised" || kernelEvent.type === "lift.asked")
      )
        request.guestEvidence?.changed?.(text, [
          targetId || undefined,
          ...(kernelEvent.type === "lift.asked" ? [] : people)
            .filter(seenPerson)
            .map((one) => (one.kind === "persona" ? one.personaId : shown(one.objectId)?.id)),
        ]);
      // Earlier bearers receive no command receipt. Read the load before it left its support.
      const touch =
        kernelEvent.type === "lift.raised" && bears && map && placeIn(entry.before) === spaceId
          ? feltByBearer(
              { ...map, facts: await factsOf() },
              entry.before,
              kernelEvent.payload.objectId,
              "something",
            )
          : undefined;
      await emit(
        event.partitionSequence,
        event,
        "together",
        {
          protocolVersion: 1,
          type: "perception",
          cursor: position(event.partitionSequence),
          resolverVersion: "together@1",
          reasonCode: modality === "social" ? "direct-target" : "space-contents",
          modality,
          simulationTime: event.simulationTime,
          spaceId,
          detailLevel: "full",
          description: [text, light, touch?.text].filter(Boolean).join(" "),
          ...(targetId && { targetId }),
        },
        undefined,
        undefined,
        unknown ? [] : people,
      );
      continue;
    }
    if (kernelEvent?.type === "trade.lapsed") {
      const map = visitors ?? visitor?.policy;
      const behavior = behaviorPolicyOf(resources.map(({ value }) => value));
      const description = describeTradeLapse(kernelEvent.payload, personaId, (side) =>
        tradeSideWords(side, behavior, (id) => {
          const item = map?.entities.find((one) => one.id === id);
          const shown = item && visitorItem(map!, visitor, item, true);
          return shown && handlingName(shown);
        }),
      );
      if (description === undefined) continue;
      await emit(event.partitionSequence, event, "trade", {
        protocolVersion: 1,
        type: "perception",
        cursor: position(event.partitionSequence),
        resolverVersion: "trade-lapse@1",
        reasonCode: "direct-target",
        modality: "social",
        simulationTime: event.simulationTime,
        spaceId,
        detailLevel: "full",
        description,
      });
      continue;
    }
    if (kernelEvent?.type === "claim.lapsed") {
      // Seen by whoever is there: at the plot or thing, or in the room itself, as a visitor would be.
      const { payload } = kernelEvent;
      const plant =
        payload.place === "space"
          ? undefined
          : at.entities.find(({ objectId }) => objectId === payload.objectId);
      const place = payload.place === "space" ? payload.spaceId : plant?.spaceId;
      if (
        dark ||
        place !== spaceId ||
        (policy &&
          !hasFullDetail(
            senseSubject(at, policy, anchor, plant, event.eventId, "sight"),
            observerId,
          ))
      )
        continue;
      const map = visitors ?? visitor?.policy;
      const item = map?.entities.find(({ id }) => id === plant?.objectId);
      // Named only as this visitor's senses show it, by the id they know it by.
      const shown = map && item && visitorItem(map, visitor, item, true);
      const name = handlingName(shown, "this place");
      const targetId = map === undefined ? plant?.objectId : shown?.id;
      await emit(event.partitionSequence, event, "lapse", {
        protocolVersion: 1,
        type: "perception",
        cursor: position(event.partitionSequence),
        resolverVersion: "claim-lapse@1",
        reasonCode: "space-contents",
        modality: "sight",
        simulationTime: event.simulationTime,
        spaceId,
        detailLevel: "full",
        description: `Nobody tended ${name}, and the claim on it has lapsed.`,
        ...(targetId === undefined ? {} : { targetId }),
      });
      continue;
    }
    if (!kernelEvent || kernelEvent.type === "structure.damaged") {
      const damage = kernelEvent?.payload;
      const act =
        damage?.notice && damage.change
          ? {
              targetId: damage.change.objectId,
              spaceId: damage.change.spaceId,
              notice: { ...damage.notice, change: damage.change },
            }
          : visitorSoundSource(event);
      // A guest's answer to its own act already tells it what came of it.
      const own =
        request.after !== undefined &&
        event.principalId === principalId &&
        event.attribution.personaId === personaId &&
        event.attribution.worldMembershipId === worldMembershipId;
      if (!act || (own && !kernelEvent && !act.notice)) continue;
      const { eventId, commandId, partitionSequence } = event;
      const { targetId, spaceId: actedAt } = act;
      const { notice } = act;
      const prior = notice && beforeDamage(at, notice);
      const sides =
        notice && prior
          ? [
              ...(notice.change.to !== "fallen" || notice.origin !== actedAt
                ? [{ state: prior, room: notice.origin, lit: notice.originLit }]
                : []),
              ...(notice.change.to === "fallen"
                ? [{ state: at, room: actedAt, lit: notice.lit }]
                : []),
            ]
          : [{ state: at, room: actedAt, lit: false }];
      const sight = notice && (await sees());
      const hearing = (await bodySensesOf()).includes("hearing");
      const candidates = sides.flatMap(({ state, room, lit }) =>
        (["sight", "sound"] as const).flatMap<
          NonNullable<ReturnType<typeof resolveAnchoredPerception>> & { room: SpaceId }
        >((modality) => {
          if (modality === "sight" ? !(sight && lit && room === spaceId) : !hearing) return [];
          if (!policy) {
            const local = room === spaceId;
            // A local damage notice needs no acting visitor. Only visitor sounds carry farther.
            if (!notice || !local) {
              if (!visitors || event.type !== VISITOR_USE || !actingPersona) return [];
              if (
                !local &&
                !hearsBeyond(
                  state,
                  visitors,
                  policy,
                  anchor,
                  room,
                  actingPersona,
                  VISITOR_SOUNDS.noise.carries,
                )
              )
                return [];
            }
            return [
              {
                room,
                spaceId,
                modality,
                detailLevel: local ? ("full" as const) : ("reduced" as const),
                simulationTime: event.simulationTime,
                resolverVersion: "visitor-handling@1",
                reasonCode: local ? "space-contents" : "nearby-peer",
              },
            ];
          }
          const result = resolveAnchoredPerception(
            state,
            { eventId, commandId, targetId, spaceId: room, modality },
            policy,
            anchor,
            // Damage sight uses the recorded light, not the room after the fall.
            modality === "sight" ? "recorded-light" : (visitor ?? "no-visitor-map"),
          );
          return result ? [{ ...result, room }] : [];
        }),
      );
      const heard =
        candidates.find((item) => item.detailLevel === "full" && item.modality === "sight") ??
        candidates.find((item) => item.detailLevel === "full") ??
        candidates[0];
      const reasonCode = CANDIDATE_SOURCES.find((code) => code === heard?.reasonCode);
      if (!heard || !reasonCode) continue;
      const { modality, detailLevel, simulationTime, resolverVersion } = heard;
      const way =
        modality === "sound" &&
        visitors &&
        heard.room !== spaceId &&
        visitorSoundComesBy(visitors, at.commons, spaceId, heard.room, at);
      const from =
        heard.room === spaceId ? "here" : way ? `from the way “${way}”` : "in the distance";
      await emit(partitionSequence, event, modality, {
        protocolVersion: 1,
        type: "perception",
        cursor: position(partitionSequence),
        modality,
        simulationTime,
        spaceId,
        resolverVersion,
        reasonCode,
        detailLevel,
        description:
          modality === "sight" && notice
            ? detailLevel === "full"
              ? clipped(
                  await visibleNotice(
                    notice,
                    spaceId === actedAt,
                    async (id) =>
                      (await shownThing(at, visitor, id)) ??
                      (prior && (await shownThing(prior, visitor, id))),
                  ),
                )
              : notice.change.to === "fallen"
                ? "Something falls."
                : "Something breaks."
            : event.type === VISITOR_USE || notice
              ? `You hear ${soundOfUse(event.payload, notice)} ${from}.`
              : detailLevel === "full"
                ? captions.sound
                : describePerception(visitors, { ...heard, type: event.type }),
      });
      continue;
    }
    if (!policy) continue;
    const source = { eventId: event.eventId, commandId: event.commandId, kernelEvent };
    let sensed = resolveAnchoredPerception(at, source, policy, anchor, visitor ?? "no-visitor-map");
    const effects: string[] = [];
    for (const cue of request.cues) {
      if (cue.sourceEventId !== event.eventId || Date.parse(cue.expiresAt) <= now()) continue;
      const modality = ["sound", "footstep", "splash"].includes(cue.kind) ? "sound" : "sight";
      if (dark && modality === "sight") continue;
      const heard = senseCue(at, source, policy, anchor, cue, modality, visitor);
      if (!heard || heard.modality !== modality) continue;
      sensed ??= heard;
      if (heard.detailLevel === "full") effects.push(captions[cue.kind]);
    }
    if (!sensed) continue;
    const { reasonCode, modality, simulationTime, resolverVersion } = sensed;
    const inclusion = CANDIDATE_SOURCES.find((code) => code === reasonCode);
    if (!inclusion) continue;
    const common = {
      protocolVersion: 1,
      type: "perception",
      cursor: position(event.partitionSequence),
      modality,
      simulationTime,
      spaceId,
      resolverVersion,
      reasonCode: inclusion,
    } as const;
    const player = request.guestEvidence !== undefined || watching || placeIn(at) != null;
    const perceived =
      player &&
      (kernelEvent.type === "movement.region-entered" ||
        kernelEvent.type === "movement.region-exited")
        ? { ...event, crossingMovementId: kernelEvent.payload.movementId }
        : event;
    const labels = visitor ? publicLabels(visitor, !dark) : visitors;
    const descriptionLabels =
      labels?.eventPhrasing?.length && !(await sees())
        ? {
            ...labels,
            spaces: labels.spaces.map((space) => ({
              ...space,
              name: "Somewhere",
              description: "You cannot see.",
            })),
          }
        : labels;
    // Keep the existing public wording for observers with a limited sensory view.
    let description = describePerception(
      descriptionLabels,
      { ...sensed, type: kernelEvent.type },
      player || visitor !== undefined,
    );
    if (sensed.detailLevel === "reduced") {
      await emit(event.partitionSequence, perceived, modality, {
        ...common,
        detailLevel: "reduced",
        description,
      });
      continue;
    }
    const added = [
      ...(kernelEvent.type === "character.called" ? [quotation(kernelEvent.payload.text)] : []),
      ...effects,
    ];
    if (added.length) {
      // The caption gives way to the words said and to what came of the event.
      const suffix = ` ${added.join(" ")}`;
      const available = CAPTION_LIMIT - suffix.length;
      if (description.length > available)
        description = `${description
          .slice(0, available - 1)
          .replace(/[\uD800-\uDBFF]$/u, "")
          .trimEnd()}…`;
      description += suffix;
    }
    await emit(event.partitionSequence, perceived, modality, {
      ...common,
      detailLevel: "full",
      description,
      ...(sensed.actorId === undefined ? {} : { actorId: sensed.actorId }),
      ...(sensed.targetId === undefined ? {} : { targetId: sensed.targetId }),
    });
  }
  if (pendingLight) await pendingLight();
  await hearThrough(last);
  return finish();
}
