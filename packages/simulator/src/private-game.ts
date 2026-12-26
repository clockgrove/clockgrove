import {
  decodeOpaqueId,
  type MediaKind,
  type ObjectId,
  type SpaceId,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import {
  createWorldState,
  validateWorldState,
  type WorldState,
  withoutThing,
} from "@clockgrove/domain";
import {
  activeBraces,
  addVisitorItem,
  audibleStandingSounds,
  authoredStep,
  BROUGHT_ARCHETYPES,
  type Brace,
  type BroughtKind,
  blowSteps,
  bodyKind,
  bodyOf,
  bringingRule,
  broughtItem,
  broughtObjectId,
  burningSpaces,
  CONDITION_STEPS,
  type ConditionStep,
  canBar,
  canonicalBytes,
  canonicalSerialize,
  carriedLoad,
  changeFastening,
  fasteningCondition as conditionOf,
  conditionValue,
  conditionWords,
  decideVisitorAction,
  decideVisitorMedia,
  decideVisitorMobility,
  decideVisitorReferee,
  decideVisitorRefereeFound,
  decideVisitorSense,
  decideVisitorUse,
  describeUseCondition,
  doorHold,
  emptyVisitorSenses,
  type FasteningCondition,
  type FasteningHold,
  fallSteps,
  fitDenial,
  forceFastening,
  forcingHeard,
  forcingMemory,
  freeHands,
  type HeardSound,
  type HelpKind,
  heardStandingSounds,
  helperDenial,
  holdersOf,
  fasteningResistance as holding,
  holdsFast as holds,
  indexVisitorMap,
  isBroughtArchetype,
  issuedVisitorHandle,
  type LadenEffects,
  type LiveDecisionRecord,
  LOAD_WORDS,
  type Load,
  type LoadBand,
  landing,
  leftSentence,
  loadSteps,
  lookAsVisitor,
  lookAsVisitorOnLiveWorld,
  lossesOf,
  type Matter,
  type MobilityState,
  mendRefusal,
  nameReading,
  nextFall,
  type ObjectUse,
  perceivedWords,
  push,
  refusalWords,
  remembersVisitorExit,
  replayVisitorSense,
  resolveVisitorTarget,
  type SoundHearing,
  sensing,
  settlingOrder,
  shares,
  standingSoundChanges,
  standingSoundHeard,
  stepOn,
  thingFasteningHold,
  VISITOR_BODY_KIND,
  type VisitorMap,
  type VisitorSenseFact,
  type VisitorSenses,
  visitorDark,
  visitorInView,
  visitorInventory,
  visitorItem,
  visitorItemById,
  visitorItemsOf,
  visitorRefereeChoices,
  visitorRefereeDiscoveryChoices,
  wayHelpDenial,
  wearSteps,
} from "@clockgrove/kernel";
import {
  characterEntityMovable,
  type ElementClassRecord,
  type Fastening,
  type GameFact,
  movableCharacterMessage,
  type PlainFactRecord,
  PRIVATE_GAME_VISITORS_CEILING,
  type PrivateGameCharacter,
  type PrivateGameRules,
  playedCharacter,
  playedCharacterMessage,
  SKILL_RESULTS,
  type SkillResult,
  VISITOR_BODY,
} from "@clockgrove/world-pack-sdk";
import {
  actionScene,
  type availableActions,
  type SceneThing,
  sceneItems,
  visitedRooms,
} from "./assists.js";
import {
  type DamageBook,
  type DamageChange,
  derivePieces,
  emptyBook,
  type LiveThing,
} from "./breakage.js";
import { bytesEqual } from "./canonical-decode.js";
import { type Aboard, journeyDenial, passengers, stillAboard } from "./carriers.js";
import { bindCave } from "./cave.js";
import { called, capitalized, yours } from "./cave-commands.js";
import { type CaveMemberSession, caveSessions } from "./cave-game.js";
import { type CaveChooser, caveGames } from "./cave-session.js";
import {
  type BurnedThing,
  breakElements,
  type ElementAct,
  type ElementChange,
  type ElementRefusal,
  type Elements,
  type ElementWorld,
  elementRefusalReason,
  elementRules,
  fireCues,
  stepElements,
  toldElements,
  type Where,
} from "./elements.js";
import { bindExpedition } from "./expedition.js";
import { expeditionSessions } from "./expedition-game.js";
import { expeditionGames } from "./expedition-session.js";
import {
  type Hint,
  type HintResult,
  type HintScreen,
  type HintVerdict,
  hintScreen,
  observations,
  selectHint,
} from "./hints.js";
import { answerFacts, bodySenses, examineText, type KnownFact, triedFacts } from "./plain-facts.js";
import {
  CHARACTER_MEMORY_LINES,
  CHARACTER_TEXT_LIMIT,
  type CharacterAnswer,
  type CharacterReply,
  type CharacterTalkRequest,
  characterReply,
  journaledReply,
  NO_AUTHORITY_MARKER,
  witnessed as remembered,
} from "./private-game-characters.js";
import {
  type Alongside,
  BECAME,
  type FeedObserver,
  GAVE_BACK,
  placeLight,
  THING_MARK,
  type WitnessedDeed,
  witness,
  witnessNamed,
} from "./private-game-feed.js";
import {
  type DealStart,
  dealTo,
  type Holdings,
  holdingDealer,
  movePiece,
  pieceReading,
  returnHand,
} from "./private-game-holdings.js";
import {
  type AskKind,
  askHandle,
  type Helper,
  type Helping,
  inHelp,
  isGuest,
  NO_HELP,
  settle as settleHelp,
  sharedOf,
  steadying,
  without as withoutGuest,
} from "./private-game-together.js";
import {
  didTo,
  leavingsOf,
  ordinalOf,
  ownJournal,
  personOf,
  rememberedNames,
  touched,
} from "./private-game-visitors.js";
import { type GameMoment, type GameRows, GameWorld, ownState } from "./private-game-world.js";
import { SCENARIO_LIMITS } from "./scenario/document.js";
import { clonePlain } from "./scenario/support.js";
import { shortestWalkthrough } from "./walkthrough.js";
import {
  type Belief,
  beliefLines,
  type Deed,
  foldWord,
  type Height,
  hushAgreed,
  offeredActs,
  raining,
  type Standing,
  type WordState,
  type WordTurn,
} from "./word.js";

type SenseAction = Parameters<typeof decideVisitorSense>[3];

/** An act a test of skill can cover, as the player's app sends it with how the try went. */
export type SkillTry = {
  readonly kind: "try";
  readonly result: SkillResult;
  readonly action: PlainGameAction;
};

export type GameAction = PlainGameAction | SkillTry;

export type PlainGameAction =
  | { readonly kind: "board"; readonly objectId: ObjectId }
  | { readonly kind: "disembark"; readonly objectId: ObjectId }
  | {
      readonly kind: "pull" | "ride" | "drive" | "row" | "tip";
      readonly objectId: ObjectId;
      readonly exit: string;
    }
  | SenseAction
  | { readonly kind: "move"; readonly exit: string }
  | {
      readonly kind: "put";
      readonly objectId: ObjectId;
      readonly containerId: ObjectId;
    }
  | { readonly kind: "pickup" | "drop"; readonly objectId: ObjectId }
  | {
      readonly kind: "use";
      readonly toolId: ObjectId;
      readonly targetId: ObjectId;
      readonly use: ObjectUse;
    }
  | {
      readonly kind: "talk";
      readonly characterId: string;
      readonly topic?: string;
      /** In an ordinary game: the model's answer, which the game resolves into `reply`. */
      readonly answer?: CharacterAnswer;
      /** The reply as journaled; replay passes it back so no model is asked. */
      readonly reply?: CharacterReply;
    }
  | { readonly kind: "say"; readonly text: string }
  /** In a shared game, words only the visitor `personId` names hears. */
  | {
      readonly kind: "whisper";
      readonly personId: string;
      readonly text: string;
    }
  /**
   * Give a carried thing to a character, decided at once; to another visitor, an offer that waits
   * for their `accept`, the thing staying in the giver's hands until then.
   */
  | {
      readonly kind: "give";
      readonly objectId: ObjectId;
      readonly characterId: string;
    }
  | { readonly kind: "wait" }
  /** In an ordinary game: push a character here, a deed against its person. */
  | { readonly kind: "shove"; readonly characterId: string }
  /** In an ordinary game: ask a character here not to tell anyone what it knows of you. */
  | { readonly kind: "hush"; readonly characterId: string }
  /** Pour a carried holder into another holder or onto a thing; without `into`, onto the ground. */
  | { readonly kind: "pour"; readonly objectId: ObjectId; readonly into?: ObjectId }
  /** Hold a carried thing, a lit light say, to another thing; with a `personId`, see below. */
  | { readonly kind: "hold"; readonly objectId: ObjectId; readonly targetId: ObjectId }
  /**
   * Open (`unfasten`) or fasten again what fastens an exit here, by its name, or a thing, by its
   * handle: with a carried key, the `word`, or by hand from its inside.
   */
  | { readonly kind: "unfasten" | "fasten"; readonly target: string; readonly word?: string }
  /** Break what holds an exit or a thing by force, with a carried prying `toolId` if any. */
  | { readonly kind: "force"; readonly target: string; readonly toolId?: ObjectId }
  /** Set a carried thing down against the exit `exit` here, to hold it shut. */
  | { readonly kind: "brace"; readonly objectId: ObjectId; readonly exit: string }
  /** Teach know-how the visitor holds to a visitor (by person id) or a character in the same place. */
  | { readonly kind: "teach"; readonly knowHow: string; readonly to: string }
  /** Be taught know-how by a character in the same place who holds it. */
  | { readonly kind: "learn"; readonly knowHow: string; readonly from: string }
  /** Read a thing within reach that holds know-how. */
  | { readonly kind: "read"; readonly objectId: ObjectId }
  /** In a game with tiredness: rest a turn. */
  | { readonly kind: "rest" }
  /** In a game with holdings: show one held piece to, or pass it to, the visitor `personId` here. */
  | {
      readonly kind: "show" | "pass";
      readonly pieceId: string;
      readonly personId: string;
    }
  /** In a game with holdings: play one held piece for everyone here to see. */
  | { readonly kind: "play"; readonly pieceId: string }
  /** Play a recording, or show a photograph, a visitor brought, for everyone here. */
  | { readonly kind: "play"; readonly objectId: ObjectId }
  /**
   * Bring a photo or recording the media desk passed into the world, in the visitor's hands.
   * `media` is what the host's store says of the caller's own `item`; a player never supplies it,
   * and the journal keeps it on the act's event.
   */
  | {
      readonly kind: "bring";
      readonly item: string;
      readonly media?: BroughtMediaFact;
    }
  /** In a game someone joined, call back a thing another visitor holds, from the entry. */
  | { readonly kind: "recall"; readonly objectId: ObjectId }
  /** In a cave, bank a carried treasure at home; `drop` only sets a thing down there. */
  | { readonly kind: "deposit"; readonly objectId: ObjectId }
  /** In an expedition, refill a carried light from the fuel of the place named `from`. */
  | {
      readonly kind: "refill";
      readonly target: ObjectId;
      readonly from: string;
    }
  | {
      readonly kind: "referee";
      readonly action: string;
      readonly toolId?: ObjectId;
      readonly targetId?: ObjectId;
      readonly ruling?: RefereeRuling;
      /** When the ruling is a talk: the character's answer the runtime asked for, as a talk's. */
      readonly answer?: CharacterAnswer;
    }
  /** Strike a thing in reach with a carried tool; a visitor only where the pack allows harm. */
  | { readonly kind: "hit"; readonly toolId: ObjectId; readonly targetId: string }
  /** Mend a marked or cracked thing with a thing of its material and a carried tool. */
  | {
      readonly kind: "mend";
      readonly targetId: ObjectId;
      readonly materialId: ObjectId;
      readonly toolId: ObjectId;
    }
  /** Lay a rigid thing of at least an armful across a container or a thing that opens. */
  | { readonly kind: "bar"; readonly objectId: ObjectId; readonly targetId: ObjectId }
  | { readonly kind: "claim"; readonly objectId: ObjectId }
  /** The claimer lets the visitor `personId` damage the thing. */
  | { readonly kind: "allow"; readonly objectId: ObjectId; readonly personId: string }
  /** The visitor who started the game puts a broken thing back, by its pack id or name. */
  | { readonly kind: "restore"; readonly objectId: string }
  /** Ask the person `personId` here to lift a loose thing with you, or to hold one you carry. */
  | {
      readonly kind: "lift" | "hold";
      readonly objectId: ObjectId;
      readonly personId: string;
    }
  /** Ask the person `personId` here for a leg up through a high way, or to steady a way. */
  | {
      readonly kind: "leg-up" | "steady";
      readonly exit: string;
      readonly personId: string;
    }
  /**
   * Say yes to the open ask of the visitor `personId`: only a yes lets it touch you. The yes names
   * what it agrees to, as `together` lists the ask: its `help`, and its `objectId` or `exit`. An ask
   * changed since is not agreed to.
   */
  | {
      readonly kind: "accept";
      readonly personId: string;
      readonly help: AskKind;
      readonly objectId?: ObjectId;
      readonly exit?: string;
    }
  /** Say no to the open ask of the visitor `personId`. */
  | { readonly kind: "decline"; readonly personId: string }
  /** End what you do with others (a lift, a hold, a steadied way) and withdraw your ask. */
  | { readonly kind: "let-go" };

/** What a bring records of the file: its kind and its words' SHA-256, never the words. */
export interface BroughtMediaFact {
  readonly kind: BroughtKind;
  readonly wordsSha256: string;
}

/** A photo, recording or film as it is shown or played: a brought one's id and never its words. */
export interface PrivateGameMedia {
  readonly medium: "photograph" | "recording" | "film";
  /** Brought: the media desk's random id, by which the host finds the words while they are kept. */
  readonly mediaId?: string;
}

/** What the pack's author gave a photo, recording or film of their own; no game stores it. */
export interface AuthoredMedia {
  readonly words: string;
  readonly assetId?: string;
}

/** The words and asset the pack's author gave the thing `id`, if it is a medium of theirs. */
export function authoredMedia(
  entities: PrivateGameDefinition["policy"]["entities"],
  id: string,
): AuthoredMedia | undefined {
  const media = entities.find((entity) => entity.id === id)?.media;
  const words = media?.transcript ?? media?.description;
  if (words === undefined) return undefined;
  return { words, ...(media?.assetId !== undefined && { assetId: media.assetId }) };
}

/**
 * What the pack's author gave the medium whose showing the entry at `position` of the whole journal
 * perceived, for a host to add as that perception leaves it; undefined for any other entry.
 */
export function authoredShown(
  entities: PrivateGameDefinition["policy"]["entities"],
  journal: readonly GameEvent[],
  position: number,
): AuthoredMedia | undefined {
  const entry = journal[position - 1];
  if (entry?.kind !== "perception" || entry.perception.kind !== "media") return undefined;
  const act = journal[entry.cause - 1];
  if (act?.kind !== "action" || act.event.kind !== "played" || !("objectId" in act.event))
    return undefined;
  const { mediaId, objectId } = act.event;
  return mediaId === undefined ? authoredMedia(entities, objectId) : undefined;
}

/** Who left a photo, recording or film a visitor has before them, as the game's journal has it. */
export interface WhoLeft {
  readonly thing: { readonly id: string; readonly name: string };
  /** Who last put it down, or brought it; null for one that lies where the author put it. */
  readonly by: { readonly id: string; readonly name: string } | null;
  /** The game's turn they did it in. */
  readonly turn: number | null;
  readonly text: string;
  /** The recorded acts that say so, oldest first; `event`, the visitor's own position of their own. */
  readonly causes: readonly {
    readonly kind: "brought" | "left";
    readonly by: { readonly id: string; readonly name: string };
    readonly turn: number;
    readonly text: string;
    readonly event?: number;
  }[];
}

/** In a shared game, one ask or one piece of help this visitor is part of. */
export interface PrivateGameTogether {
  /** `asked`: the person asks this visitor; `asking`: this visitor asks them; `with`: in force. */
  readonly kind: "asked" | "asking" | "with";
  readonly person: PrivateGamePerson;
  /** The help asked or given, or `give`: a gift offered and waiting for a yes. */
  readonly help: AskKind;
  /** What the ask or help is about, by this visitor's handle for the thing, or the way's name. */
  readonly objectId?: string;
  readonly exit?: string;
  readonly text: string;
}

/**
 * The action a journaled act replays: an app's claimed try again as that claim, so a replay
 * reaches the same result as the visitor's own word; every other act as it was journaled.
 */
export function journaledAction(entry: {
  readonly action: GameAction;
  readonly skill?: { readonly source: string; readonly result: SkillResult };
  readonly event?: Extract<GameEvent, { kind: "action" }>["event"];
}): GameAction {
  const { action, skill, event } = entry;
  // A bring replays with what its event recorded of the file.
  if (action.kind === "bring" && event?.kind === "brought")
    return { ...action, media: { kind: event.mediaKind, wordsSha256: event.wordsSha256 } };
  return skill?.source === "app-claim" && action.kind !== "try"
    ? { kind: "try", result: skill.result, action }
    : action;
}

/**
 * How a test of skill went, as the journal keeps it: the result, and whether it is the claim of
 * the app of the visitor `by` or the fair result the rules give without one.
 */
export interface SkillRecord {
  readonly test: string;
  readonly result: SkillResult;
  readonly source: "app-claim" | "fair-default";
  readonly by: string;
}

/** What one result of a test of skill would cause, worked out by the rules before the try. */
export interface SkillConsequence {
  readonly happens: boolean;
  readonly words: string;
  /** The ids of the points it would earn. */
  readonly points: readonly string[];
  readonly won: boolean;
}

export type SkillPreview =
  | { readonly ok: false; readonly refusal: Refusal }
  | {
      readonly ok: true;
      readonly test: {
        readonly id: string;
        readonly does: string;
        readonly results: Readonly<Record<SkillResult, SkillConsequence>>;
      };
    };

const noSkillTest = {
  code: "no-skill-test",
  reason: "That act takes no test of skill here.",
} as const;
const unknownSkillResult = {
  code: "unknown-skill-result",
  reason: "A try is good, fair or poor.",
} as const;
const skillNotYours = {
  code: "skill-not-yours",
  reason: "A test of skill can't take from another visitor.",
} as const;

export interface PrivateGamePerson {
  readonly id: string;
  readonly name: string;
  readonly proper?: true;
  readonly article?: string;
  readonly kind: "visitor" | "inhabitant";
}

export interface PrivateGameSpeech {
  readonly speaker: PrivateGamePerson;
  readonly text: string;
  /** A whisper, heard by the one visitor it was for. */
  readonly private?: true;
}

export type PrivateGamePerception =
  | ({ readonly kind: "speech" } & PrivateGameSpeech)
  | { readonly kind: "arrived" | "left"; readonly person: PrivateGamePerson }
  | {
      readonly kind: "act";
      readonly person: PrivateGamePerson;
      readonly text: string;
    }
  /** Another showed a photograph or film, or played a recording. */
  | ({
      readonly kind: "media";
      readonly person: PrivateGamePerson;
      readonly text: string;
    } & PrivateGameMedia)
  /** A sound from an act the perceiver did not see, such as a forcing nearby. */
  | { readonly kind: "heard"; readonly text: string };

/** Another's act changed the light where the visitor stands. */
export interface PrivateGameLightChange {
  readonly kind: "light";
  readonly light: PrivateGameLight;
  readonly text: string;
}

/** A visitor's feed adds, in an ordinary game, the sound changes they heard and others' wins. */
export type PrivateGameFeedPerception =
  | PrivateGamePerception
  | PrivateGameLightChange
  | { readonly kind: "heard" | "won" | "recalled"; readonly text: string }
  /** A fire's light, smoke or sound reaching the visitor. */
  | {
      readonly kind: "fire";
      readonly sense: "sight" | "smell" | "hearing";
      readonly text: string;
    };

/** One entry of a visitor's feed, at their own journal position. */
export interface PrivateGameFeedEntry {
  readonly position: number;
  readonly cause: number;
  readonly perception: PrivateGameFeedPerception;
}

type CharacterFact =
  | { readonly kind: "boarded" | "disembarked"; readonly objectId: string }
  | { readonly kind: "talked"; readonly characterId: string }
  | { readonly kind: "said" }
  | { readonly kind: "whispered" }
  | {
      readonly kind: "gave";
      readonly objectId: string;
      readonly characterId: string;
    }
  | { readonly kind: "waited" }
  | { readonly kind: "shoved" | "hushed"; readonly characterId: string }
  | {
      readonly kind: "fastening";
      readonly change: "unfastened" | "fastened" | "forced" | "braced";
      /** The fastening opened, fastened or broken; a brace or a forcing of braces alone has none. */
      readonly fasteningId?: string;
    }
  | { readonly kind: "recalled"; readonly objectId: string }
  | { readonly kind: "hit" | "mended"; readonly targetId: string }
  | { readonly kind: "barred"; readonly objectId: string; readonly targetId: string }
  | { readonly kind: "claimed" | "allowed" | "restored"; readonly objectId: string }
  | { readonly kind: "taught" | "learned" | "read"; readonly knowHow: string }
  | { readonly kind: "rested" }
  /** Asked for help, answered an ask, or let go ([together](../../kernel/docs/together.md)). */
  | { readonly kind: "asked" | "answered" | "let-go" }
  /** Took the gift `objectId` the visitor `from` (their person id) offered, with a yes. */
  | { readonly kind: "received"; readonly objectId: string; readonly from: string }
  | { readonly kind: "showed" | "passed" }
  | { readonly kind: "played"; readonly pieceId: string }
  | ({ readonly kind: "played"; readonly objectId: string } & Pick<
      PrivateGameMedia,
      "medium" | "mediaId"
    >)
  /** The thing, the desk's random media id, who brought it, where, and its words' fingerprint. */
  | {
      readonly kind: "brought";
      readonly objectId: string;
      readonly mediaId: string;
      readonly mediaKind: BroughtKind;
      readonly wordsSha256: string;
      readonly personaId: string;
      readonly spaceId: string;
    }
  /** The expedition command a structured action played. */
  | {
      readonly kind: "expedition";
      readonly command: string;
      /** The action was fatal and answered `confirm`: it takes effect when repeated. */
      readonly warned?: true;
    };

export type RefereeProposal =
  | { readonly kind: "none" }
  | {
      readonly kind: "mark";
      readonly grade: 1 | 2 | 3;
      readonly toolId?: string;
      readonly targetId?: string;
    }
  | { readonly kind: "found"; readonly thing: string }
  /** One act the player could name where they stand, played exactly as that act. */
  | { readonly kind: "act"; readonly act: GameAction }
  /** Looking closely at, touching, smelling or listening to a thing, a person or the place. */
  | {
      readonly kind: "examine";
      readonly sense: RefereeSense;
      readonly objectId?: string;
    };

export const REFEREE_SENSES = ["look", "touch", "smell", "listen"] as const;
export type RefereeSense = (typeof REFEREE_SENSES)[number];

export type RefereeRuling =
  | RefereeProposal
  | {
      readonly refused: "referee-off" | "referee-budget" | "referee-unavailable";
    };

/** What the referee may decide for one described action; the model picks `none` or one offer. */
export interface RefereeMenu {
  readonly action: string;
  readonly tool?: string;
  readonly target?: string;
  readonly conditions: ReturnType<typeof visitorRefereeDiscoveryChoices>["conditions"];
  /** What the player perceives where they stand, by the handles the offers name. */
  readonly scene: RefereeScene;
  readonly offers: readonly (Exclude<RefereeProposal, { kind: "none" }> & {
    readonly tool?: string;
    readonly target?: string;
  })[];
}

/** The place, things and people a referee menu's acts and examinations name. */
export interface RefereeScene {
  readonly place?: { readonly name: string; readonly description: string };
  readonly things: readonly {
    readonly id: string;
    readonly name: string;
    readonly description: string;
    readonly carried: boolean;
  }[];
  readonly people: readonly { readonly id: string; readonly name: string }[];
  /** Each way out by the name `move` takes: where it is known to lead, and what is seen to shut it. */
  readonly exits: readonly { readonly name: string; readonly description: string }[];
  /** What else an act names by id: held pieces, know-how, visitors and things elsewhere. */
  readonly others?: readonly { readonly id: string; readonly name: string }[];
}

type RefereeInput = Pick<
  Extract<GameAction, { kind: "referee" }>,
  "action" | "toolId" | "targetId"
>;

type RefereeEvent = { readonly kind: "referee" };
/** A pour or a hold: no point names one. */
type ElementEvent =
  | { readonly kind: "poured"; readonly objectId: string; readonly into?: string }
  | { readonly kind: "held"; readonly objectId: string; readonly targetId: string };
/** A recall's fact: the pack id of the thing called back and the visitor who held it. */
type RecallEvent = {
  readonly kind: "recalled";
  readonly objectId: string;
  readonly from: string;
};

interface RefereeAnswer {
  readonly changed: boolean;
  readonly reason: string;
  readonly mark?: 1 | 2 | 3;
  readonly toolId?: string;
  readonly targetId?: string;
  /** The named act the referee chose, played as that act. */
  readonly act?: GameAction;
  /** The examination the referee chose: the sense and, unless the place, the thing or person. */
  readonly examined?: { readonly sense: RefereeSense; readonly objectId?: string };
}

const lastVisitor = "You are the only visitor here; the game stays yours.";
const unknownVisitor = "No other visitor here has that id.";
const noEffect = "That action has no supported effect here.";
const noAct = "Nothing you can do here matches that. Try one of the actions look lists.";
const played = "Played as the act it names.";
const refereeRefusals = {
  "referee-off": "The referee is off for this game.",
  "referee-budget": "The referee has no budget left for this action.",
  "referee-unavailable": "The referee could not decide this action.",
} as const;
const unknownCharacter = {
  ok: false,
  code: "unknown-character",
  reason: "No one here answers to that name.",
} as const;

type Space = Parameters<typeof decideVisitorMobility>[0]["spaceDefinitions"][number];
export interface PrivateGameDefinition {
  readonly state: WorldState;
  /** The seeded world's serialized random state; a game with holdings deals from it. */
  readonly randomState?: string;
  readonly policy: VisitorMap & {
    readonly opening?: string;
    /** The media kinds the pack allows, and those of them it grants guests; the host reads them. */
    readonly allowedMedia?: readonly MediaKind[];
    readonly guestMedia?: readonly MediaKind[];
    readonly game?: PrivateGameRules;
    /** The validated pack's plain facts, present only when it declares some. */
    readonly facts?: readonly PlainFactRecord[];
    /** The element class of each material the facts name, as the pack build recorded them. */
    readonly elementClasses?: readonly ElementClassRecord[];
    readonly spaceDefinitions: readonly (Space & {
      readonly frame: { readonly frameId: string };
    })[];
  };
}

export interface Guest {
  readonly gameId: string;
  readonly guestId: string;
}

export interface GameIssuer {
  issue(): Guest;
}

/** A visitor of a game, in join order; the name only when one was given. */
export interface GameVisitor {
  readonly guestId: string;
  readonly name?: string;
}

export type JoinResult =
  | { readonly ok: true; readonly session: PlayableGameSession }
  | { readonly ok: false; readonly refusal: Refusal };

/**
 * `by` names the acting visitor once someone has joined the game; before that every entry is the
 * starter's.
 */
export type GameEvent =
  | {
      readonly kind: "hint-request";
      readonly screen?: HintVerdict;
      readonly by?: string;
    }
  | ({ readonly kind: "hint"; readonly cause: number } & Hint)
  | ({
      readonly kind: "started";
      readonly name?: string;
      readonly agreed?: readonly "harm"[];
      /** With holdings: where this game's shuffle began in the holdings stream. */
      readonly deal?: { readonly draw: number; readonly state: readonly string[] };
    } & Guest)
  | ({ readonly kind: "joined"; readonly agreed?: readonly "harm"[] } & GameVisitor)
  | {
      readonly kind: "action";
      readonly by?: string;
      readonly action: GameAction;
      readonly event: GameFact | CharacterFact | RefereeEvent | RecallEvent | ElementEvent;
      readonly ruling?: RefereeAnswer;
      /** The test of skill the act took, when the pack declares one for it. */
      readonly skill?: SkillRecord;
      readonly facts?: readonly VisitorSenseFact[];
      /** What caught, went out, burned away, poured or spilled on this turn. */
      readonly matter?: readonly ElementChange[];
      /** A cave's live character choices for this action, replayed on resume. */
      readonly decisions?: readonly LiveDecisionRecord[];
    }
  /** The visitor was warned `action` would bring parts down; repeated next, it goes ahead. */
  | { readonly kind: "warned"; readonly by?: string; readonly action: GameAction }
  | {
      readonly kind: "perception";
      readonly cause: number;
      /** In a shared ordinary game: the visitor who perceived it. */
      readonly for?: string;
      readonly perception: PrivateGameFeedPerception;
      /** Of an act that changed a thing: the ids this perception named to its observer then. */
      readonly named?: readonly string[];
    }
  /** Another visitor's win, told to the visitor `for`. */
  | {
      readonly kind: "won";
      readonly cause: number;
      readonly for: string;
      readonly text: string;
    }
  /** The visitor `guestId` left the game, or was removed by the leading visitor `by`. */
  | { readonly kind: "left"; readonly guestId: string; readonly by?: string }
  /** A thing the visitor `for` held was called back by the action at `cause`; `text` tells them. */
  | {
      readonly kind: "recalled";
      readonly cause: number;
      readonly for: string;
      readonly text: string;
    }
  | {
      readonly kind: "hearing";
      readonly cause: number;
      readonly hearing: SoundHearing;
    }
  | {
      readonly kind: "point";
      readonly id: string;
      readonly cause: number;
      readonly by?: string;
    }
  /**
   * A thing the visitor `for` brought was deleted, by them, the world's owner, or because the media
   * desk no longer keeps its file: from here on it is in no turn of the game, and this entry is the
   * cause.
   */
  | {
      readonly kind: "withdrawn";
      readonly objectId: string;
      readonly mediaId: string;
      readonly by: "bringer" | "owner" | "desk";
      readonly for: string;
    }
  | { readonly kind: "undo"; readonly action: number | null }
  | { readonly kind: "start-over" };

export interface SoundExplanation {
  readonly kind: SoundHearing["kind"];
  readonly text: string;
  readonly cause: number;
  /** The kind of action that caused it, given only when that action is the hearer's own. */
  readonly act?: GameAction["kind"];
  readonly position: number;
  /** The standing sound's description, as `heard` names it; never its id. */
  readonly sound?: string;
  /** The exit it was heard through, as `heard` gives it; absent when it is in the hearer's room. */
  readonly exit?: string;
}

/** One position of a game's shared world, with each visitor's place in it. */
interface Turn extends MobilityState {
  readonly aboard?: Aboard;
  readonly senses: VisitorSenses;
  /** Each hearing of the turn, by the visitor who heard it. */
  readonly heard: readonly {
    readonly guestId: string;
    readonly change: SoundExplanation;
  }[];
  /** Each line a pack's character heard of a standing sound stopping or returning this turn. */
  readonly echoes?: readonly { readonly personaId: WorldPersonaId; readonly line: string }[];
  readonly places: ReadonlyMap<string, SpaceId>;
  /** What the things are made of now: wet or dry, how hot, what they hold. */
  readonly elements?: Elements;
  /** The visitor who last carried each thing, kept until a recall puts the thing back. */
  readonly carried?: ReadonlyMap<ObjectId, WorldPersonaId>;
  /** Someone has joined: the game stays shared after the others leave. */
  readonly shared?: true;
  readonly earned: readonly EarnedPoint[];
  readonly outcome: "playing" | "won";
  readonly action: number;
  /** The visitor whose accepted action made this turn. */
  readonly actor?: string;
  /** The tool a `use` resolved to, as its journaled operand may be a public handle. */
  readonly tool?: ObjectId;
  /** What that action showed of itself, for whoever could see or hear it. */
  readonly witnessed?: Omit<Parameters<typeof witness>[2], "before" | "after">;
  /** In a game with holdings: every visitor's hand and the undealt pile. */
  readonly holdings?: Holdings;
  /** Each person's know-how, by `holderOf` key, in the order they came by it. */
  readonly knows: ReadonlyMap<string, readonly KnowHowRecord[]>;
  /** In a game with tiredness: each visitor's, by guest id, when above zero. */
  readonly tired: ReadonlyMap<string, number>;
  /** Asks and help in force among the game's people; none when absent. */
  readonly helping?: Helping;
  /**
   * The characters helping someone as this turn ended, who stayed for its meetings. A visitor who
   * leaves takes their help with them but not this: the turn already happened.
   */
  readonly stayed?: ReadonlySet<string>;
  /** The thing a lift with another took up this turn, or a let-go set down, and whose act it was. */
  readonly borne?: { readonly objectId: ObjectId; readonly by: string; readonly taken: boolean };
  /** The turns taken before this one, where a search keeps this turn alone. */
  readonly day?: number;
  /** Each fastening whose condition differs from the pack's start, by id. */
  readonly latches?: Readonly<Record<string, FasteningCondition>>;
  /** The things set against doors, while they still lie there. */
  readonly braces?: readonly Brace[];
  /** What play has done to things and bodies so far. */
  readonly book: Book;
}

type Book = DamageBook<WorldState["entities"][number]>;

/** One change in a thing's history, as `thingHistory` tells it. */
export interface ThingChange {
  /** The thing's pack id, or a visitor's person handle for a body. */
  readonly thing: string;
  /** The position in the game's journal of the act that caused it. */
  readonly cause: number;
  readonly act: string;
  /** The person handle of the visitor who acted or set the fire; none for a fire the author set. */
  readonly by?: string;
  readonly how: DamageChange["how"];
  /** The condition before: told to a visitor other than the owner and claimer only if they saw it. */
  readonly from?: string;
  readonly to: string;
  readonly pieces?: readonly string[];
  readonly spilled?: readonly string[];
  readonly used?: string;
  /** In a collapse: the thing whose change came just before; for a fall, where it came to rest. */
  readonly after?: string;
  readonly on?: string;
  readonly place?: string;
}

/** A thing's history: the changes the reader may know, latest last, and what it shows now. */
export interface ThingHistory {
  readonly changes: readonly ThingChange[];
  readonly shows?: string;
}

/**
 * One step of the chain behind a thing, as its reader perceived it. `missed` holds nothing else: a
 * step they did not perceive is never described, whoever told them of it.
 */
export type WhyStep =
  | { readonly kind: "missed" }
  | {
      readonly kind: "change";
      /** How the thing was before: "The Chair was whole." */
      readonly before: string;
      /** What was done, by "You" or another's name: "Bo hit the Chair with the Hammer." */
      readonly act: string;
      /** What it did to the thing: "The Chair cracked." */
      readonly outcome: string;
      /** The changed thing's name. */
      readonly thing: string;
      /** The names of every thing `act` names, and of the changed one. */
      readonly things: readonly string[];
      /** The name of the visitor who acted, unless the reader did. */
      readonly people: readonly string[];
    }
  /** The thing as the reader perceives it now, always last. */
  | { readonly kind: "now"; readonly text: string; readonly thing: string };

/** The chain of causes behind a thing, oldest step first. */
export interface WhyChain {
  readonly thing: string;
  readonly steps: readonly WhyStep[];
}

/** What a game's visitors share: the world, its journal, its score and its turns. */
interface Table {
  readonly gameId: string;
  readonly turns: Turn[];
  readonly journal: GameEvent[];
  readonly costs: { cause: number; cost: number }[];
  /** Keyed by hint text and discovery state, so undo and start over keep them. */
  readonly verdicts: Map<string, boolean>;
  /** The visitors still present, in join order; the first leads the game. */
  readonly members: Member[];
  /** Someone has joined, so the game stays shared after others leave. */
  shared: boolean;
  charges: number;
  /** The brought things deleted from this game: their media ids, by thing. */
  readonly withdrawn: Map<string, string>;
  /**
   * The world as the host's session began, once it plays live. A journal being replayed and a
   * search have none: they look at each turn as a list.
   */
  began?: GameMoment;
  world?: GameWorld;
  /** A search's throwaway table: its visitors take in no answers, only the turns count. */
  readonly quiet?: true;
}

interface Member extends GameVisitor {
  readonly personaId: WorldPersonaId;
  /** The visitor's place in join order, counting those who left: their handle never passes on. */
  readonly ordinal: number;
  readonly session: PlayableGameSession;
  /** Drop the visitor's walkthrough once the shared world has changed. */
  forget(): void;
  /** Take in what the visitor's place shows after another visitor's turn. */
  observe(): void;
  /** The ids this visitor's own answers showed, and, in a contested replay, their view after each turn. */
  views(): ReadonlySet<string>;
  /** Mark the visitor gone, keeping their view of `turn` from the place they stood. */
  depart(turn: Turn, spaceId: SpaceId): void;
  /** Play `action` without composing any answer: whether the game took it. */
  attempt(action: GameAction): boolean;
}

/** A turn as one visitor stands in it. */
type Seat = Omit<Turn, "places"> & { readonly spaceId: SpaceId };

export interface EarnedPoint {
  readonly id: string;
  readonly cause: number;
  readonly event: GameFact;
  /** In a game someone joined: the visitor whose action, or hearing, earned it. */
  readonly by?: string;
}

export type Refusal = { readonly code: string; readonly reason: string };

/**
 * A piece of know-how a person holds, and how they came by it: taught (by a visitor's person id or
 * a character's id; none for a character's know-how from before the game), read (in a thing, by the
 * id the reader saw it under) or worked out by doing (the act that did it). It is held or not:
 * nothing about it counts up.
 */
export interface KnowHowRecord {
  readonly id: string;
  readonly name: string;
  readonly cause:
    | { readonly kind: "taught"; readonly by?: string }
    | { readonly kind: "read"; readonly thing?: string }
    | { readonly kind: "worked-out"; readonly by?: GameFact };
}

/** Acts that are always work: taking up, stowing, hitting, mending, forcing, bracing, barring. */
const work = new Set<GameAction["kind"]>([
  "pickup",
  "put",
  "hit",
  "mend",
  "force",
  "brace",
  "bar",
  "tip",
  "pull",
  "row",
]);

/** Work tires a body: taking up, stowing, using, breaking, mending and blocking, not eating. */
const working = (action: GameAction) =>
  work.has(action.kind) || (action.kind === "use" && action.use !== "consume");

/** The key of a visitor's or a character's know-how on a turn. */
export const holderOf = (who: { readonly guestId: string } | { readonly characterId: string }) =>
  "guestId" in who ? `visitor:${who.guestId}` : `character:${who.characterId}`;

export type PrivateGameLight = "daylight" | "lantern" | "dark";

type VisitorLook = ReturnType<typeof lookAsVisitor>;
type SeenLook = Extract<VisitorLook, { ok: true }>;

export interface GameAnswer extends Guest {
  readonly turn: number;
  /**
   * In a private game: how many times this visitor has changed place over the turns so far. Two
   * answers with the same count were given in the same place, dark or not; it says nothing of
   * which place. Caves and expeditions, which always name the place, omit it.
   */
  readonly moves?: number;
  readonly score: number;
  readonly maximumScore?: number;
  readonly rank?: string;
  readonly outcome: Turn["outcome"];
  readonly look:
    | Exclude<VisitorLook, { ok: true }>
    | (Omit<SeenLook, "entities"> & {
        readonly entities: readonly (SeenLook["entities"][number] & {
          readonly lit?: boolean;
          /** A thing in an open container: what holds it, as look shows that holder. */
          readonly container?: {
            readonly id: ObjectId;
            readonly name: string;
            readonly proper?: true;
            readonly article?: string;
          };
        })[];
      });
  readonly light: PrivateGameLight;
  readonly inventory: readonly {
    readonly id: ObjectId;
    readonly name: string;
    readonly proper?: true;
    readonly article?: string;
    readonly description: string;
    /** On a light source only: whether it burns. */
    readonly lit?: boolean;
  }[];
  readonly people: readonly PrivateGamePerson[];
  /** The photograph, recording or film this act showed or played. */
  readonly media?: PrivateGameMedia & Partial<AuthoredMedia> & { readonly objectId: string };
  readonly speech?: readonly PrivateGameSpeech[];
  readonly refusal?: Refusal;
  readonly sounds?: readonly string[];
  /** Each sound in `sounds`, by its description, with the exit it is heard through. */
  readonly heard?: readonly HeardSound[];
  /**
   * In a game with limited light: the light, by the pack's id and name, and how much of its
   * capacity is left.
   */
  readonly lightLeft?: {
    readonly id: string;
    readonly name: string;
    readonly left: number;
    readonly capacity: number;
  };
  readonly changes?: readonly SoundExplanation[];
  /**
   * The sound changes others' actions made this visitor hear since their own action before this
   * answer's, in order, as `whySounds()` gives them. In a game played in rounds it goes back a
   * round of orders and has their own too, because a settled round is read, not answered.
   */
  readonly heardSince?: readonly SoundExplanation[];
  readonly found?: readonly {
    readonly id: ObjectId;
    readonly name: string;
    readonly proper?: true;
    readonly article?: string;
  }[];
  /**
   * In a game with fastenings, while the place is lit: each fastening on an exit here or a thing
   * shown, and each thing set against an exit here, with what it is and whether it holds.
   */
  readonly fastenings?: readonly {
    /** The exit's name, or the thing's handle. */
    readonly target: string;
    readonly kind: string;
    readonly condition: FasteningCondition | "braced";
    readonly words: string;
  }[];
  /** The character choices behind this turn, recorded or fixed. */
  readonly explanations?: readonly string[];
  readonly ruling?: RefereeAnswer;
  /** The test of skill this act took: its result, whose word it is, and what it did. */
  readonly skill?: Omit<SkillRecord, "by"> & { readonly happens: boolean; readonly words: string };
  /** In an ordinary game, the plain facts the visitor's senses reach from where they stand. */
  readonly facts?: readonly KnownFact[];
  /** In an ordinary game's light: a forced fastening here, and prints in soft ground until rain. */
  readonly traces?: readonly { readonly kind: "forced" | "prints"; readonly text: string }[];
  /** In a game with know-how: what this visitor knows, each with its cause. */
  readonly knowHow?: readonly KnowHowRecord[];
  /** In a game with tiredness: this visitor's, from 0 to the pack's limit. */
  readonly tiredness?: { readonly level: number; readonly limit: number };
  /** In a game that allows harm, how hurt the visitor's own body is. */
  readonly hurt?: "bruised" | "hurt";
  /** In a shared game: asks waiting on this visitor or theirs, and help in force. */
  readonly together?: readonly PrivateGameTogether[];
  /** In a world that carries by body and thing: how laden the visitor is, and what it does. */
  readonly load?: {
    readonly band: LoadBand;
    readonly words: string;
    readonly effects: LadenEffects;
  };
  /**
   * In a game with holdings: the visitor's own pieces and, when the pack lets others count them,
   * how many each other visitor here holds.
   */
  readonly holding?: {
    readonly pieces: readonly {
      readonly id: string;
      readonly name: string;
      readonly description?: string;
    }[];
    readonly others?: readonly {
      readonly id: string;
      readonly name: string;
      readonly count: number;
    }[];
  };
}

function loadAnswer(load: Load): NonNullable<GameAnswer["load"]> {
  return { band: load.band, words: LOAD_WORDS[load.band], effects: load.effects };
}

export interface GameSnapshot extends GameAnswer, MobilityState {
  readonly senses: VisitorSenses;
  readonly latches?: Turn["latches"];
  readonly braces?: Turn["braces"];
  readonly spaceId: SpaceId;
  readonly earned: Turn["earned"];
  readonly journal: GameEvent[];
}

/** A cave snapshot is its answer and journal; only an ordinary game adds its world state. */
export type PrivateGameSnapshot = GameAnswer & {
  readonly journal: GameEvent[];
} & Partial<Omit<GameSnapshot, keyof GameAnswer | "journal">>;

/** Ordinary and cave games share one session interface. */
export interface PrivateGameSession {
  read(): GameAnswer;
  /**
   * `decisions` replays live character choices made by `decide` against this same state. With
   * `rebind`, it replays their choices against the menus regenerated for this game's guest.
   */
  act(action: GameAction, decisions?: readonly LiveDecisionRecord[], rebind?: boolean): GameAnswer;
  /** Whether a cave or an expedition would take `action` now; an ordinary game answers its own. */
  accepts?(action: GameAction): boolean;
  /**
   * In a cave, what a referee's menu tells beyond the look: what is seen to shut each way, by its
   * name, and the things the visitor can call back from where they stand. For a visitor who left,
   * the refusal their acts get.
   */
  refereeView?():
    | { readonly refusal: Refusal }
    | {
        readonly refusal?: undefined;
        readonly ways: ReadonlyMap<string, string>;
        readonly recalls: readonly { readonly id: string; readonly name: string }[];
      };
  /**
   * In a cave or an expedition whose pack sorts what things are made of, the burned things the
   * visitor can put back from where they stand; undefined where no pour or hold does anything.
   */
  refereeElements?():
    | { readonly burned: readonly { readonly id: string; readonly name: string }[] }
    | undefined;
  /**
   * Whether another visitor's turn since this visitor's last made `action` impossible, so that its
   * refusal names that change; only a shared ordinary game answers, and it changes nothing. Each
   * operand must be an id one of this visitor's own recorded answers contained, or one in view now.
   */
  contested?(action: GameAction): boolean;
  /** A cave's talk request for one of the pack's characters, as `PlayableGameSession` says. */
  characterTalk?: PlayableGameSession["characterTalk"];
  /** A cave asks `choose` for each character choice the action meets, without changing the game. */
  decide?(action: GameAction, choose: CaveChooser): Promise<readonly LiveDecisionRecord[]>;
  /**
   * The reasons behind the action at a journal position, when there are any. The player's view
   * (the default) tells only what acted in their own room, in the pack's names; the operator's
   * view names every choice and routine by id, with how each choice was made.
   */
  explanations?(position: number, view?: "player" | "operator"): readonly string[] | undefined;
  undo(): GameAnswer;
  startOver(): GameAnswer;
  why(): EarnedPoint[];
  /** `verdict` answers the question `hintScreen` asked; a cave or expedition ignores it. */
  hint(verdict?: HintVerdict): HintResult;
  /** Whether the next authored hint reveals something unseen, when a judgement must decide. */
  hintScreen?(): HintScreen | undefined;
  hintCosts(): { cause: number; cost: number }[];
  history(): { entry: GameEvent; place: string | undefined }[];
  whySounds(): SoundExplanation[];
  snapshot(): PrivateGameSnapshot;
  /**
   * For the host only, never a visitor: the game's world as it stands, one row per thing, and the
   * rows changed since this game was started or resumed.
   */
  gameRows(): GameRows;
}

/** A session as `start` and `resume` give it: a cave answers no referee, route or action list. */
export interface PlayableGameSession extends PrivateGameSession {
  /** The referee menu for one described action, or why the referee cannot rule on it. */
  referee(
    input: RefereeInput,
  ):
    | { readonly ok: false; readonly refusal: Refusal }
    | { readonly ok: true; readonly request: RefereeMenu };
  /** What each result of the test of skill `action` takes would cause, or why it takes none. */
  skillTest(action: PlainGameAction): SkillPreview;
  /** What a model needs to answer `talk` as the character, or why the talk is refused. */
  characterTalk(input: {
    readonly characterId: string;
    readonly topic?: string;
  }):
    | { readonly ok: false; readonly refusal: Refusal }
    | { readonly ok: true; readonly request: CharacterTalkRequest };
  /** The route back to a visited place, by its name. */
  wayBack(
    place: string,
    occurrence?: number,
  ): ReturnType<ReturnType<typeof visitedRooms>["wayBack"]>;
  /** The actions the player could take now. */
  availableActions(): ReturnType<typeof availableActions>;
  /** Asks and help in force now, by ids: the winnability search keys its positions on them. */
  helping(): Helping;
  /** The place, exits, things and actions a look shows, each by a public handle. */
  scene(): PrivateGameScene;
  /** The game's present visitors in join order, the leading one first. */
  visitors(): GameVisitor[];
  /** A present visitor's own session in this game. */
  visitor(guestId: string): PlayableGameSession | undefined;
  /** Leave a shared game; what the visitor held lies where they stood. It takes no turn. */
  leave(): GameAnswer;
  /**
   * For the host only: takes the brought thing `objectId` out of every turn, once its file and
   * words are erased, by its bringer, the world's owner or the media `desk`. It takes no turn and
   * is allowed in a finished game; false when the thing was never brought here or is out already.
   */
  withdraw?(objectId: string, by: "bringer" | "owner" | "desk"): boolean;
  /** The leading visitor removes another, as if that visitor left. */
  remove(guestId: string): GameAnswer;
  /** What the visitor perceived after their own journal position `after`. */
  perceptions(after?: number): PrivateGameFeedEntry[];
  /**
   * The thing `operand` (an id, a name or an issued handle) names for this visitor now, as their
   * act would resolve it; undefined when it names nothing they reach. A single-visitor game omits it.
   */
  target?(operand: string): string | undefined;
  /**
   * The changes to the thing `objectId` (a pack id) and to what it came from, or with none every
   * change in the game. The game's starter and the thing's claimer get every one; any other
   * visitor gets those their own acts made or their feed perceived, and what the thing shows.
   */
  thingHistory?(objectId?: string): ThingHistory;
  /**
   * The recorded causes behind the thing `thing`: the id this visitor's answer shows it under, or
   * the pack id of one they saw change. Only what this visitor perceived is in words, the game's
   * starter and the thing's claimer included. Undefined for a thing they perceive nothing of.
   */
  whyChain?(thing: string): WhyChain | undefined;
  /**
   * Who left the photo, recording or film `thing`, the id this visitor's answer shows it under, and
   * when; or why the visitor can't ask that of it.
   */
  whoLeft?(thing: string): WhoLeft | { readonly refusal: Refusal };
  /** What `observer`, a visitor or a character, would have perceived of every active turn. */
  feedFor?(observer: FeedObserver): PrivateGameFeedPerception[];
  /**
   * For the host only, never a visitor: what one character of an ordinary game believes others
   * did, and its fear and distrust of each face it knows; undefined for no such character.
   */
  beliefsOf?(characterId: string): { beliefs: Belief[]; standings: Standing[] } | undefined;
  /**
   * The game's own active turns, every visitor's together, after any undo or start-over, and
   * whether the game is finished: won, or at the turn limit.
   */
  standing(): GameStanding;
}

/** A game's active turn count and whether it is finished: won, or at the turn limit. */
export interface GameStanding {
  readonly turns: number;
  readonly finished: boolean;
}

/** Whether a game with `turns` active turns and `outcome` is finished. */
/** The archetype of every piece: a piece goes wherever a visitor carries it. */
const PIECE_ARCHETYPE = "clockgrove.piece";

function finishedGame(turns: number, outcome: Turn["outcome"]) {
  return outcome === "won" || turns >= SCENARIO_LIMITS.steps;
}

/** What a look shows: a place, exits and things by public handles, and the actions open now. */
export interface PrivateGameScene {
  readonly place?: {
    readonly id: string;
    readonly name: string;
    readonly description: string;
  };
  readonly exits: readonly {
    readonly id: string;
    readonly name: string;
    readonly description: string;
  }[];
  readonly things: readonly SceneThing[];
  /** The world's inhabitants here, by the id `talk` and `give` take. */
  readonly people?: readonly { readonly id: string; readonly name: string }[];
  readonly actions: readonly (ReturnType<typeof availableActions>[number] | PlayMedia)[];
}
type PlayMedia = Extract<PlainGameAction, { kind: "play"; objectId: ObjectId }>;
type ActionEntry = Extract<GameEvent, { kind: "action" }>;

/** A referee action's text: 1 to 512 UTF-16 units, nonblank, well formed and free of NUL. */
function checkRefereeText(action: unknown) {
  // The HTTP layer validates first, so a bad text here is a caller bug.
  if (
    typeof action !== "string" ||
    !action.trim() ||
    action.length > 512 ||
    action.includes("\u0000") ||
    !action.isWellFormed()
  )
    throw new Error("Invalid referee action text");
}

/** A value as canonical JSON, keys sorted, so a ruling matches its offer whatever its key order. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

type ActOffer = Extract<RefereeProposal, { kind: "act" | "examine" }>;

/**
 * Every act the scene could name, once each, then each sense's examination of the place, each
 * thing and each person: the referee chooses among these, and the rules decide what follows.
 */
function actOffers(scene: RefereeScene, acts: readonly GameAction[]): ActOffer[] {
  const seen = new Set<string>();
  const offers: ActOffer[] = [];
  for (const act of acts) {
    const key = canonical(act);
    if (seen.has(key)) continue;
    seen.add(key);
    offers.push({ kind: "act", act });
  }
  for (const objectId of [
    undefined,
    ...scene.things.map(({ id }) => id),
    ...scene.people.map(({ id }) => id),
  ])
    for (const sense of REFEREE_SENSES)
      offers.push({ kind: "examine", sense, ...(objectId !== undefined && { objectId }) });
  return offers;
}

/**
 * What an act, examine or none ruling plays on `menu`: the named act, an examination, or a refusal
 * that spends no turn. `undefined` for a mark, a discovery or no ruling, which the game rules itself.
 */
function chosenOffer(
  menu: RefereeMenu,
  ruling: RefereeRuling | undefined,
): { refusal: Refusal } | ActOffer | undefined {
  if (!ruling || "refused" in ruling) return undefined;
  if (ruling.kind === "none") return { refusal: { code: "no-effect", reason: noAct } };
  if (ruling.kind !== "act" && ruling.kind !== "examine") return undefined;
  const key = canonical(ruling);
  const offer = menu.offers.find(
    (choice): choice is ActOffer =>
      (choice.kind === "act" || choice.kind === "examine") && canonical(choice) === key,
  );
  return (
    offer ?? {
      refusal: { code: "referee-unavailable", reason: refereeRefusals["referee-unavailable"] },
    }
  );
}

/** The chosen act as it is played: a talk carries the character's answer the runtime asked for it. */
function withAnswer(act: GameAction, input: GameAction): GameAction {
  return act.kind === "talk" && input.kind === "referee" && input.answer !== undefined
    ? { ...act, answer: input.answer }
    : act;
}

/** An act ruling's answer: the named act's, with the ruling that names it. */
function playedAnswer(answer: GameAnswer, act: GameAction): GameAnswer {
  return {
    ...answer,
    ruling: {
      changed: !answer.refusal,
      reason: answer.refusal?.reason ?? played,
      act,
    },
  };
}

/** An examine ruling's answer: what that sense tells, with no turn taken. */
function examinedAnswer(
  answer: GameAnswer,
  offer: Extract<ActOffer, { kind: "examine" }>,
  things: RefereeScene["things"],
): GameAnswer {
  const told = examineText(answer, offer.objectId, offer.sense, things);
  const { sense, objectId } = offer;
  return {
    ...answer,
    ruling: {
      changed: false,
      reason: told ?? noAct,
      examined: { sense, ...(objectId !== undefined && { objectId }) },
    },
  };
}

/**
 * A cave or an expedition plays no referee actions and offers no assists; it refuses rather
 * than fails.
 */
function caveSession(
  cave: PrivateGameSession | CaveMemberSession,
  placeId: (spaceId: string) => string,
  seats?: WeakMap<PrivateGameSession, CaveMemberSession>,
): PlayableGameSession {
  const off: Refusal = {
    code: "referee-off",
    reason: refereeRefusals["referee-off"],
  };
  const { decide } = cave;
  function referee(input: RefereeInput) {
    checkRefereeText(input.action);
    const seen = cave.refereeView?.();
    // A visitor who left is offered nothing: the cave went on without them.
    if (seen?.refusal) return { ok: false, refusal: seen.refusal } as const;
    const { ways, recalls = [] } = seen ?? {};
    const elements = cave.refereeElements?.();
    const others = [...recalls, ...(elements?.burned ?? [])];
    const { turn, outcome, fastenings, people } = cave.read();
    if (finishedGame(turn, outcome))
      return {
        ok: false,
        refusal:
          outcome === "won"
            ? { code: "won", reason: "Undo or start over to play again." }
            : { code: "turn-limit", reason: "Undo or start over to continue." },
      } as const;
    const scene = playedScene(cave, placeId);
    const view: RefereeScene = {
      ...(scene.place && {
        place: { name: scene.place.name, description: scene.place.description },
      }),
      things: scene.things.map(({ id, name, description, carried }) => ({
        id,
        name,
        description,
        carried,
      })),
      // Everyone here can be examined, other visitors too; a cave's own acts reach only its people.
      people: people.map(({ id, name }) => ({ id, name })),
      exits: scene.exits.map(({ name, description }) => ({
        name,
        description: ways?.get(name) ?? description,
      })),
      ...(others.length && {
        others: [...new Map(others.map((other) => [other.id, other])).values()],
      }),
    };
    const acts: GameAction[] = scene.place
      ? caveCandidates(
          { name: scene.place.name, exits: scene.exits },
          scene.things,
          scene.people ?? [],
          fastenings,
        )
      : [];
    for (const { id } of recalls)
      acts.push({ kind: "recall", objectId: decodeOpaqueId(id, "ObjectId") });
    if (elements) {
      for (const { id } of elements.burned) acts.push({ kind: "restore", objectId: id });
      const items = scene.things.map(({ id, carried }) => ({
        objectId: decodeOpaqueId(id, "ObjectId"),
        carried,
      }));
      for (const { objectId } of items.filter(({ carried }) => carried))
        acts.push({ kind: "pour", objectId }, ...elementActs(objectId, items));
    }
    const request: RefereeMenu = {
      action: input.action,
      conditions: [],
      scene: view,
      offers: actOffers(view, acts),
    };
    return { ok: true, request } as const;
  }
  /** The act a referee action plays, when its ruling names one this cave offers. */
  function chosen(action: GameAction) {
    if (action.kind !== "referee") return undefined;
    const menu = referee(action);
    return menu.ok ? chosenOffer(menu.request, action.ruling) : undefined;
  }
  // A cave seats several visitors as any game does; an expedition seats one.
  const seating: Pick<
    PlayableGameSession,
    "visitors" | "visitor" | "leave" | "remove" | "standing" | "perceptions"
  > =
    "enter" in cave
      ? {
          visitors: () => cave.visitors(),
          visitor: (guestId) => {
            const seat = cave.visitor(guestId);
            return seat && caveSession(seat, placeId, seats);
          },
          leave: () => cave.leave(),
          remove: (guestId) => cave.remove(guestId),
          standing: () => cave.standing(),
          perceptions: (after) => cave.perceptions(after),
        }
      : {
          visitors: () => [{ guestId: cave.read().guestId }],
          visitor: (guestId) => (guestId === cave.read().guestId ? session : undefined),
          leave: () => ({
            ...cave.read(),
            refusal: { code: "last-visitor", reason: lastVisitor },
          }),
          remove: () => ({
            ...cave.read(),
            refusal: { code: "unknown-visitor", reason: unknownVisitor },
          }),
          standing: () => {
            const { turn, outcome } = cave.read();
            return { turns: turn, finished: finishedGame(turn, outcome) };
          },
          perceptions: (after = 0) =>
            cave.history().flatMap(({ entry }, index) =>
              entry.kind === "perception" && index + 1 > after
                ? [
                    {
                      position: index + 1,
                      cause: entry.cause,
                      perception: entry.perception,
                    },
                  ]
                : [],
            ),
        };
  const session: PlayableGameSession = {
    ...cave,
    // The game itself refuses a referee action it cannot play, so a refusal cancels a pending
    // warning there and its journal keeps the cancel; the answer carries the protocol's reason.
    act: (action, decisions, rebind) => {
      const choice = chosen(action);
      if (choice && "kind" in choice) {
        if (choice.kind === "act")
          return playedAnswer(
            session.act(withAnswer(choice.act, action), decisions, rebind),
            choice.act,
          );
        return examinedAnswer(cave.read(), choice, playedScene(cave, placeId).things);
      }
      if (action.kind === "try") return { ...cave.read(), refusal: noSkillTest };
      const answer = cave.act(action, decisions, rebind);
      if (action.kind !== "referee") return answer;
      const menu = referee(action);
      const refusal = !menu.ok
        ? menu.refusal
        : (choice?.refusal ??
          (action.ruling && "refused" in action.ruling
            ? { code: action.ruling.refused, reason: refereeRefusals[action.ruling.refused] }
            : action.ruling
              ? { code: "referee-unavailable", reason: refereeRefusals["referee-unavailable"] }
              : off));
      return { ...answer, refusal };
    },
    ...(decide && {
      decide: async (action, choose) => {
        const choice = chosen(action);
        if (choice && "kind" in choice && choice.kind === "act")
          return decide.call(cave, choice.act, choose);
        return action.kind === "referee" || action.kind === "try"
          ? []
          : decide.call(cave, action, choose);
      },
    }),
    referee,
    skillTest: () => ({ ok: false, refusal: noSkillTest }),
    helping: () => NO_HELP,
    characterTalk: (input) =>
      cave.characterTalk?.(input) ?? {
        ok: false,
        refusal: {
          code: "policy-denied",
          reason: "This game's characters answer by its own rules.",
        },
      },
    wayBack: () => null,
    availableActions: () => [],
    scene: () => playedScene(cave, placeId),
    ...seating,
  };
  if ("enter" in cave) seats?.set(session, cave);
  return session;
}

/**
 * A cave's or an expedition's look: its answer's place, exits, things and people, each by the
 * pack id its own actions take, and the typed actions it would take now.
 */
function playedScene(
  game: PrivateGameSession,
  placeId: (spaceId: string) => string,
): PrivateGameScene {
  const { look, inventory, people, fastenings } = game.read();
  if (!look.ok) return { exits: [], things: [], actions: [] };
  const seen: readonly ((typeof look.entities)[number] & {
    readonly lit?: boolean;
  })[] = look.entities;
  const things: SceneThing[] = [
    ...seen.map(({ id, name, description, lit }) => ({
      id,
      name,
      description,
      carried: false,
      ...(lit !== undefined && { lit }),
    })),
    ...inventory.map(({ id, name, description, lit }) => ({
      id,
      name,
      description,
      carried: true,
      ...(lit !== undefined && { lit }),
    })),
  ];
  const inhabitants = people.filter(({ kind }) => kind === "inhabitant");
  const candidates = caveCandidates(look, things, inhabitants, fastenings);
  const accepts = game.accepts?.bind(game);
  return {
    place: {
      id: placeId(look.spaceId),
      name: look.name,
      description: look.description,
    },
    // An exit by the name `move` takes; where it leads stays the player's to find.
    exits: look.exits.map(({ name }) => ({
      id: name,
      name,
      description: `The way ${name}.`,
    })),
    things,
    people: inhabitants.map(({ id, name }) => ({ id, name })),
    actions: accepts ? candidates.filter((action) => accepts(action)) : [],
  };
}

/** Every typed action a cave's or an expedition's look could name, before its rules decide. */
function caveCandidates(
  look: { readonly name: string; readonly exits: readonly { readonly name: string }[] },
  things: readonly SceneThing[],
  inhabitants: readonly { readonly id: string }[],
  fastenings: GameAnswer["fastenings"],
): GameAction[] {
  const candidates: GameAction[] = [
    ...look.exits.map(({ name }) => ({ kind: "move" as const, exit: name })),
    { kind: "listen" },
    { kind: "touch" },
    { kind: "wait" },
    ...inhabitants.map(({ id }) => ({
      kind: "talk" as const,
      characterId: id,
    })),
  ];
  for (const { id, carried } of things) {
    const objectId = decodeOpaqueId(id, "ObjectId");
    if (!carried) {
      candidates.push({ kind: "pickup", objectId });
      continue;
    }
    candidates.push(
      { kind: "drop", objectId },
      { kind: "deposit", objectId },
      { kind: "light", target: objectId },
      { kind: "extinguish", target: objectId },
      { kind: "refill", target: objectId, from: look.name },
    );
    for (const { id: target } of things)
      candidates.push({
        kind: "use",
        toolId: objectId,
        targetId: decodeOpaqueId(target, "ObjectId"),
        use: "open",
      });
    for (const { id: characterId } of inhabitants)
      candidates.push({ kind: "give", objectId, characterId });
  }
  // What fastens a thing or a way in view: opened by key or hand, fastened again, or forced.
  for (const target of new Set(fastenings?.map((fastening) => fastening.target)))
    for (const kind of ["unfasten", "fasten", "force"] as const) candidates.push({ kind, target });
  return candidates;
}

/** Pouring the carried `objectId` over, and holding it to, each other thing in reach. */
function elementActs(
  objectId: ObjectId,
  items: readonly { readonly objectId: ObjectId }[],
): GameAction[] {
  return items.flatMap((other) =>
    other.objectId === objectId
      ? []
      : [
          { kind: "pour", objectId, into: other.objectId },
          { kind: "hold", objectId, targetId: other.objectId },
        ],
  );
}

/** Narrow a snapshot to an ordinary game's; walkthroughs explore only ordinary games. */
export function ordinarySnapshot(snapshot: PrivateGameSnapshot): GameSnapshot {
  if (!snapshot.state || !snapshot.possessions || !snapshot.senses || !snapshot.spaceId)
    throw new Error("Expected an ordinary private game");
  return snapshot as GameSnapshot;
}

function matches(
  pattern: GameFact,
  event: GameFact | CharacterFact | RefereeEvent | RecallEvent | ElementEvent,
) {
  switch (pattern.kind) {
    case "moved":
      return event.kind === "moved" && pattern.spaceId === event.spaceId;
    case "put":
      return (
        event.kind === "put" &&
        event.objectId === pattern.objectId &&
        event.containerId === pattern.containerId
      );
    case "use":
      return (
        event.kind === "use" && pattern.targetId === event.targetId && pattern.use === event.use
      );
    case "sensed":
      return event.kind === "sensed" && pattern.sense === event.sense;
    case "sound-stopped":
    case "sound-returned":
      return event.kind === pattern.kind && pattern.soundId === event.soundId;
    case "skill":
      return (
        event.kind === "skill" && pattern.test === event.test && pattern.result === event.result
      );
    default:
      return (
        event.kind !== "referee" &&
        event.kind !== "recalled" &&
        event.kind !== "talked" &&
        pattern.kind === event.kind &&
        "objectId" in event &&
        pattern.objectId === event.objectId
      );
  }
}

const characterFacts = new Set([
  "boarded",
  "disembarked",
  "talked",
  "said",
  "whispered",
  "gave",
  "waited",
  "recalled",
  "hit",
  "mended",
  "barred",
  "claimed",
  "allowed",
  "restored",
  "asked",
  "answered",
  "received",
  "let-go",
  "fastening",
  "taught",
  "learned",
  "read",
  "rested",
  "showed",
  "passed",
  "played",
  "brought",
  "shoved",
  "hushed",
]);
function isGameFact(
  event: GameFact | CharacterFact | RefereeEvent | RecallEvent | ElementEvent,
): event is GameFact {
  return (
    event.kind !== "referee" &&
    event.kind !== "poured" &&
    event.kind !== "held" &&
    !characterFacts.has(event.kind)
  );
}

/** Where each active thing is: its place, its container and who carries it. */
function whereabouts({ state, possessions }: MobilityState) {
  const holders = new Map<string, string>();
  for (const { objectId, holder } of possessions)
    if (holder.kind === "persona") holders.set(objectId, holder.personaId);
  const where = new Map<string, Where>();
  for (const entity of state.entities) {
    if (entity.lifecycle && entity.lifecycle.status !== "active") continue;
    const holder = holders.get(entity.objectId);
    const container = entity.containment?.containerId;
    where.set(entity.objectId, {
      spaceId: entity.spaceId,
      ...(container !== undefined && { container }),
      ...(holder !== undefined && { holder }),
    });
  }
  return where;
}

/** A game's start as its visitors read it: where the shuffle began would tell every hand. */
function withoutDeal({ deal: _deal, ...entry }: Extract<GameEvent, { kind: "started" }>) {
  return entry;
}

/**
 * A visitor as the others know them: a handle by join order, counting visitors who left, so a
 * handle is never reused; never their guest id.
 */
/** A person as a sentence names them: a visitor by name, a character with its article. */
const nameOf = (person: PrivateGamePerson) =>
  person.kind === "visitor" ? person.name : called(person);

/** Bind a validated pack and its seeded state once. Only the embedding game holds the issuer. */
export function createPrivateGameWorld(
  definition: PrivateGameDefinition,
  trustedIssuer: GameIssuer,
  /** Where this world's dealing stood when it was last open, as its `dealt()` said then. */
  options?: {
    readonly dealt?: DealStart;
    /**
     * The words of a brought photo or recording, while the host keeps them. Only what a character
     * is asked to answer from holds them; no journal, answer or perception does.
     */
    readonly words?: (mediaId: string) => string | undefined;
  },
) {
  // A private turn keeps its own conditions. Do not apply the living map a second time.
  const { fastenings: common, ...authored } = structuredClone(definition.policy);
  const state = ownState(definition.state);
  // Each thing with a mass and a material holds the pieces it could break into from the start.
  // A character is a body, never a thing to break: it has no pieces and takes no damage.
  const bodies = new Set((authored.game?.characters ?? []).map(({ id }) => id as string));
  // Nothing breaks in a cave or an expedition, so there no thing has pieces.
  const breaks = !authored.game?.cave && !authored.game?.expedition;
  const derived = derivePieces(authored.entities, (breaks && authored.facts) || [], bodies);
  const policy: typeof authored = derived.added.length
    ? {
        ...authored,
        entities: [
          ...authored.entities,
          ...derived.added.map(({ id, name, description }) => ({ id, name, description })),
        ],
        facts: [...(authored.facts ?? []), ...(derived.records as readonly PlainFactRecord[])],
        ...(authored.mobility && {
          mobility: {
            ...authored.mobility,
            archetypes: [
              ...authored.mobility.archetypes,
              { id: PIECE_ARCHETYPE, mobility: "world" as const },
            ],
          },
        }),
      }
    : authored;
  indexVisitorMap(policy);
  // This world's own list: a visitor's brought thing is added to it, and to its index.
  const described = policy.entities as (typeof policy.entities)[number][];
  const { points = [], win, ranks = [], skillTests = [] } = policy.game ?? {};
  const values = new Map(points.map(({ id, value }) => [id, value ?? 1]));
  const maximumScore =
    policy.game?.maximumScore ?? points.reduce((sum, point) => sum + (point.value ?? 1), 0);
  const titles = [...ranks].sort((a, b) => b.score - a.score);
  const protectedItems = policy.entities.some((item) => item.discoverBy || item.group);
  const hasSounds = !!policy.standingSounds?.length;
  const characters = policy.game?.characters ?? [];
  const knowHow = policy.game?.knowHow ?? [];
  const tiredness = policy.game?.tiredness;
  const holdingRules = policy.game?.holdings;
  const dealer =
    holdingRules && holdingDealer(holdingRules, definition.randomState, options?.dealt);
  const entityOf = (id: string | undefined) =>
    id === undefined ? undefined : visitorItemById(policy, id);
  /** Names a brought thing in the policy; it is in a game only while that game's state holds it. */
  function admit(thing: Parameters<typeof broughtItem>[1]) {
    if (!entityOf(thing.objectId)) addVisitorItem(described, broughtItem(policy.bringing, thing));
  }
  /** `turn` without the brought thing `objectId`, wherever it names it. */
  function withoutBrought(turn: Turn, objectId: string): Turn {
    if (!turn.state.entities.some((entity) => entity.objectId === objectId)) return turn;
    const id = decodeOpaqueId(objectId, "ObjectId");
    const other = (item: { readonly objectId?: string }) => item.objectId !== objectId;
    const { helping, braces, carried, book, tool, borne, ...rest } = turn;
    const kept = carried && new Map([...carried].filter(([thing]) => thing !== id));
    return {
      ...rest,
      state: createWorldState(withoutThing(turn.state, id)),
      possessions: turn.possessions.filter(other),
      senses: {
        ...turn.senses,
        discoveries: turn.senses.discoveries.filter(other),
        ...(turn.senses.shown && { shown: turn.senses.shown.filter((thing) => thing !== id) }),
      },
      ...(helping && {
        helping: {
          ...helping,
          asks: helping.asks.filter(other),
          lifts: helping.lifts.filter(other),
          holds: helping.holds.filter(other),
        },
      }),
      ...(braces && { braces: braces.filter(other) }),
      ...(kept?.size && { carried: kept }),
      ...(tool !== undefined && tool !== id && { tool }),
      ...(borne && other(borne) && { borne }),
      book: {
        ...book,
        bars: without(book.bars, (thing, bar) => thing === objectId || bar === objectId),
        claims: without(book.claims, (thing) => thing === objectId),
        allowed: without(book.allowed, (thing) => thing === objectId),
      },
    };
  }
  /** A character as `people` and speakers show them. */
  const inhabitant = (id: string): PrivateGamePerson => {
    const entity = entityOf(id)!;
    return { id, name: entity.name, ...nameReading(entity), kind: "inhabitant" };
  };
  for (const { id, placeId } of characters) {
    const seeded = state.entities.find(({ objectId }) => objectId === id);
    if (seeded?.spaceId !== placeId)
      throw new Error(`Character ${id} must stand in its place ${placeId}`);
    // A pack that skipped validation still cannot seat a character a visitor could move.
    const entity = entityOf(id)!;
    const archetype = policy.mobility?.archetypes.find(
      (profile) => profile.id === seeded.archetypeId.split("@")[0],
    );
    const why = characterEntityMovable(entity, policy.mobility?.bindings, archetype);
    if (why) throw new Error(movableCharacterMessage(entity, why));
    // Nor one a cave or an expedition plays by its own rules, such as an item a visitor carries.
    const played = policy.game && playedCharacter(policy.game, id);
    if (played) throw new Error(playedCharacterMessage(entity, played));
  }
  const maximum = policy.game?.visitors?.maximum ?? 1;
  if (maximum > PRIVATE_GAME_VISITORS_CEILING)
    throw new Error(`A private game holds at most ${PRIVATE_GAME_VISITORS_CEILING} visitors`);
  const entrance = decideVisitorAction(policy, null, { kind: "join" });
  if (!entrance.ok) throw new Error(entrance.reason);
  const firstPlace = entrance.spaceId;
  const elementsOf =
    policy.game?.cave || policy.game?.expedition ? undefined : elementRules(policy, bodies);
  const bodySensed = bodySenses(policy);
  // Kernel transitions replace state, so prior turns can share unchanged entities.
  const origin: Turn = {
    places: new Map(),
    ...(elementsOf && { elements: elementsOf.start }),
    state,
    possessions: [],
    earned: [],
    outcome: "playing",
    action: 0,
    senses: emptyVisitorSenses,
    heard: [],
    book: emptyBook(),
    knows: new Map(
      characters.flatMap(({ id, knows = [] }) =>
        knows.length
          ? [
              [
                holderOf({ characterId: id }),
                knows.map(({ knowHow: known, cause }) => ({
                  id: known,
                  name: knowHow.find((rule) => rule.id === known)!.name,
                  cause: { kind: cause },
                })),
              ],
            ]
          : [],
      ),
    ),
    tired: new Map(),
  };
  const fastenings = policy.game?.fastenings ?? common ?? [];
  /** A plain fact the pack records for `subject`. */
  const packFact = (subject: string, fact: string) =>
    policy.facts?.find((record) => record.subject === subject && record.fact === fact)?.value;
  // Every visitor has the pack's one visitor body, so its height.
  const height = (packFact(VISITOR_BODY, "height") ?? "ordinary") as Height;
  const soft = new Set(
    policy.spaces.flatMap(({ id }) => (packFact(id, "footing") === "soft" ? [id] : [])),
  );
  const rain = policy.game?.rain;
  /** Whether rain reaches the ground at `place`: a covered place stays dry, one in rain never is. */
  const rainedOn = (place: string, turn: number) => {
    const sky = packFact(place, "sky");
    return sky === "rain" || (sky !== "covered" && raining(rain, turn));
  };
  /** The characters helping a visitor: each stays where it helps. */
  const helpersIn = ({ lifts, holds, steadies }: Helping = NO_HELP) =>
    new Set(
      [...lifts.map(({ partner }) => partner), ...holds.map(({ by }) => by)]
        .concat(steadies.map(({ by }) => by))
        .flatMap((helper) => ("characterId" in helper ? [helper.characterId] : [])),
    );
  const ownerOf = (id: string | undefined) =>
    id === undefined ? undefined : characters.find((character) => character.owns?.includes(id))?.id;
  interface Word {
    readonly state: WordState;
    /** The height of the latest prints at each place they still lie. */
    readonly prints: ReadonlyMap<string, Height>;
    /**
     * Each forced fastening's place and what was forced: the way, or the thing's pack id, which
     * each reader names by its own discoveries.
     */
    readonly forced: readonly {
      readonly place: string;
      readonly way?: string;
      readonly entityId?: string;
    }[];
  }
  const words = new WeakMap<Turn, Word>();
  /** `state` with each character's entity where `places` puts it; the same state when none moved. */
  function placedCharacters(state: WorldState, places: ReadonlyMap<string, string>): WorldState {
    const moved = (entity: WorldState["entities"][number]) => {
      const at = places.get(entity.objectId);
      return at !== undefined && at !== entity.spaceId ? at : undefined;
    };
    if (!state.entities.some(moved)) return state;
    return {
      ...state,
      entities: state.entities.map((entity) => {
        const at = moved(entity);
        return at === undefined ? entity : { ...entity, spaceId: at as typeof entity.spaceId };
      }),
    };
  }
  /** A thing as `observer` could tell it, by its own discoveries: one it never found is "something". */
  const readingOf = (
    observer: { readonly personaId: WorldPersonaId; readonly senses: VisitorSenses },
    id: string,
    lit: boolean,
  ) => {
    const entity = entityOf(id);
    const view = entity && visitorItem(policy, observer, entity, lit);
    return view ? called(view) : "something";
  };
  const idle: Word = { state: foldWord(characters, []), prints: new Map(), forced: [] };
  /**
   * What every character believes after the turn at `upTo`, folded from the turns on demand, with
   * the prints and forced fastenings lying about: nothing of it is stored.
   */
  function wordOf(turns: readonly Turn[], journal: readonly GameEvent[], upTo: number): Word {
    const last = turns[upTo]!;
    // A game with no characters, soft ground or fastenings has nothing to fold.
    if (!characters.length && !soft.size && !fastenings.length) return idle;
    const known = words.get(last);
    if (known) return known;
    const prints = new Map<string, Height>();
    const forced: { place: string; way?: string; entityId?: string }[] = [];
    const steps: WordTurn[] = [];
    for (let index = 1; index <= upTo; index++) {
      const turn = turns[index]!;
      const before = turns[index - 1]!;
      const from = turn.witnessed?.from;
      const to = turn.witnessed?.to;
      // Rain takes every print it reaches; a walk through soft ground leaves the walker's, one
      // carried along or helped through a way by another's act included. Both come from what the
      // turn recorded, as whoever walked may have left the game since.
      const { witnessed } = turn;
      const alongside =
        witnessed && "alongside" in witnessed.deed ? witnessed.deed.alongside : undefined;
      for (const walk of [witnessed, alongside])
        if (walk && walk.from !== walk.to)
          for (const place of [walk.from, walk.to]) if (soft.has(place)) prints.set(place, height);
      for (const place of prints.keys()) if (rainedOn(place, index)) prints.delete(place);
      const lying = new Map(prints);
      const entry = journal[turn.action - 1];
      const face =
        turn.actor === undefined
          ? undefined
          : personOf({ ordinal: ordinalOf(journal, turn.actor) }).id;
      let deed: Deed | undefined;
      let hush: WordTurn["hush"];
      let act: WordTurn["act"];
      let named: WordTurn["thingAs"];
      if (entry?.kind === "action" && face && from !== undefined && to !== undefined) {
        const { event, action } = entry;
        const base = { turn: index, face, height };
        // A thing taken up or set down with another's help is taken or put back all the same, by
        // whoever asked for the lift or let go.
        const { borne } = turn;
        const taken =
          event.kind === "pickup" ? event.objectId : borne?.taken ? borne.objectId : undefined;
        const put =
          event.kind === "drop" || event.kind === "put"
            ? event.objectId
            : borne?.taken === false
              ? borne.objectId
              : undefined;
        const bearer = borne ? personOf({ ordinal: ordinalOf(journal, borne.by) }).id : face;
        const thing = (id: string) => called(entityOf(id) ?? { name: id });
        // Each character names the thing as it could tell it, seen in the light.
        const thingAs = (id: string) => (characterId: string) =>
          readingOf(
            { personaId: decodeOpaqueId(characterId, "WorldPersonaId"), senses: turn.senses },
            id,
            true,
          );
        if (taken !== undefined && ownerOf(taken)) {
          named = thingAs(taken);
          deed = {
            ...base,
            face: bearer,
            kind: "took",
            place: from,
            thing: thing(taken),
            owner: ownerOf(taken)!,
          };
        } else if (put !== undefined && ownerOf(put)) {
          named = thingAs(put);
          deed = {
            ...base,
            face: bearer,
            kind: "returned",
            place: to,
            thing: thing(put),
            owner: ownerOf(put)!,
          };
        } else if (event.kind === "fastening" && event.change === "forced") {
          const on = fastenings.find(({ id }) => id === event.fasteningId)?.on;
          const owner = on && ownerOf("entityId" in on ? on.entityId : on.spaceId);
          const entityId = on && "entityId" in on ? on.entityId : undefined;
          const way =
            action.kind === "force" && entityId === undefined
              ? `the way ${action.target}`
              : undefined;
          forced.push({ place: from, ...(way && { way }), ...(entityId && { entityId }) });
          if (entityId) named = thingAs(entityId);
          deed = {
            ...base,
            kind: "forced",
            place: from,
            thing: entityId ? thing(entityId) : (way ?? "something"),
            ...(owner && { owner }),
          };
        } else if (event.kind === "shoved")
          deed = {
            ...base,
            kind: "shoved",
            place: from,
            thing: thing(event.characterId),
            owner: event.characterId,
          };
        else if (event.kind === "hushed") hush = { face, characterId: event.characterId };
        else if (action.kind === "talk" && action.reply?.act)
          act = {
            face,
            characterId: action.characterId,
            act: action.reply.act,
            ...(action.reply.fetched !== undefined && { fetched: action.reply.fetched }),
          };
      }
      steps.push({
        lit: (place) =>
          !visitorDark(policy, place, before.state, before.senses) ||
          !visitorDark(policy, place, turn.state, turn.senses),
        litAfter: (place) => !visitorDark(policy, place, turn.state, turn.senses),
        heardFrom: (at, place) =>
          at === place ? undefined : forcingHeard(policy.spaces, at, place),
        ...(turn.stayed && { kept: turn.stayed }),
        prints: (place) => lying.get(place),
        ...(deed && { deed }),
        ...(named && { thingAs: named }),
        ...(hush && { hush }),
        ...(act && { act }),
      });
    }
    const first = turns[0]!;
    const folded = foldWord(characters, steps, {
      day: first.day ?? 0,
      kept: new Map(
        first.state.entities.flatMap(({ objectId, spaceId }) =>
          first.stayed?.has(objectId) ? [[objectId, spaceId]] : [],
        ),
      ),
    });
    // Who helps now, not who did as the turn ended: a departure frees a helper to be fetched.
    const state = { ...folded, kept: helpersIn(last.helping) };
    const word = { state, prints, forced };
    words.set(last, word);
    return word;
  }
  /** The fastenings that shut a container's lid. */
  const lids = fastenings.filter(
    (fastening): fastening is Fastening & { readonly on: { readonly entityId: string } } =>
      "entityId" in fastening.on && fastening.to === undefined,
  );
  /** The chains, nails and locks that hold one thing to another. */
  const ties = fastenings.filter(
    (
      fastening,
    ): fastening is Fastening & {
      readonly on: { readonly entityId: string };
      readonly to: string;
    } => "entityId" in fastening.on && fastening.to !== undefined,
  );
  const seenPolicies = new WeakMap<object, typeof policy>();
  /**
   * The policy as a turn's fastenings leave it: a fastened container stands shut and an opened or
   * broken one open, for every reach, look and move the kernel decides.
   */
  function seenPolicy(turn: Pick<Turn, "latches">): typeof policy {
    if ((!lids.length && !ties.length) || !policy.mobility) return policy;
    const known = seenPolicies.get(turn);
    if (known) return known;
    const seen = {
      ...policy,
      mobility: {
        ...policy.mobility,
        lids: lids.map((fastening) => ({
          objectId: fastening.on.entityId,
          open: conditionOf(turn, fastening) !== "fastened",
        })),
        ties: ties
          .filter((fastening) => conditionOf(turn, fastening) === "fastened")
          .map((fastening) => ({ objectId: fastening.on.entityId, to: fastening.to })),
      },
    };
    seenPolicies.set(turn, seen);
    return seen;
  }
  const refusals = {
    "name-invalid": "A name is 1 to 64 characters of plain text.",
    "name-taken": "That name is already used in this game.",
    "single-visitor": "This game is for one visitor.",
    "game-full": "This game has no room for another visitor.",
    "game-finished": "This game is over.",
    "shared-game": "Undo and starting over end once someone joins the game.",
    "last-visitor": lastVisitor,
    left: "You have left this game.",
    "not-starter": "Only the visitor who leads this game can do that.",
    "unknown-visitor": unknownVisitor,
    "not-held": "No other visitor holds that.",
    "harm-not-agreed": "Bodies can be harmed in this game; agree to that to join it.",
  } as const;
  const refuse = (code: keyof typeof refusals): Refusal => ({
    code,
    reason: refusals[code],
  });
  // A place, a thing, or the collective name grouped things show under.
  const taken = [
    ...[...policy.spaces, ...policy.entities].map(({ name }) => name),
    ...policy.entities.flatMap(({ group }) => (group ? [group] : [])),
  ].map((name) => name.trim().toLowerCase());

  type Entity = WorldState["entities"][number];
  /** A fact's value for `subject` as the pack, or its derived pieces, declare it. */
  const factOf = (subject: string, fact: string) =>
    policy.facts?.find((entry) => entry.subject === subject && entry.fact === fact);
  const heaps = new Set(
    [...derived.pieces.values()].flat().flatMap(({ id, heap }) => (heap ? [id] : [])),
  );
  const isAsh = (book: Book, id: string) => book.wrecks.get(id)?.ash === true;
  /** A thing's mass and material, when it has both; a heap's too, though a heap never breaks. */
  function matterOf(book: Book, id: string): Matter | undefined {
    if (bodies.has(id) || isAsh(book, id)) return undefined;
    const mass = massOf(book, id);
    const material = factOf(id, "material")?.value;
    return typeof mass === "number" && typeof material === "string"
      ? { mass, material }
      : undefined;
  }
  /** A thing's live or authored mass, whether or not it can break. */
  function massOf(book: Book, id: string): number | undefined {
    const mass = book.live.get(id)?.mass ?? factOf(id, "mass")?.value;
    return typeof mass === "number" ? mass : undefined;
  }
  /** The structure's parts in the fixed order settling reads them; none without a structure. */
  const ordered = policy.game?.structure ? settlingOrder(policy.game.structure) : [];
  /** Who claimed `id`: its claimer now, or, while it lies broken, the claimer it had. */
  const claimerOf = (book: Book, id: string) => book.claims.get(id) ?? book.wrecks.get(id)?.claim;
  function liveOf(book: Book, id: string, matter: Matter): LiveThing {
    return (
      book.live.get(id) ?? {
        step: authoredStep(factOf(id, "condition")?.value),
        mass: matter.mass,
        uses: 0,
      }
    );
  }
  const withEntry = <K, V>(map: ReadonlyMap<K, V>, key: K, value: V) =>
    new Map(map).set(key, value);
  const without = <K, V>(map: ReadonlyMap<K, V>, drop: (key: K, value: V) => boolean) =>
    new Map([...map].filter(([key, value]) => !drop(key, value)));
  /** Before a change's act is journaled, its cause is pending. */
  const PENDING = -1;

  interface Physical {
    readonly book: Book;
    readonly state: WorldState;
    readonly possessions: MobilityState["possessions"];
  }

  /**
   * Move `id` on by `steps`, attributed to `by`'s pending act. A heap, a thing without a mass and
   * a material, or one whose condition the author sealed does not change. At broken the thing
   * leaves the world: its pieces lie where it was, what it held spills, and its bars, claims and
   * wear pass to the pieces or go.
   */
  function strain(
    world: Physical,
    id: string,
    steps: number,
    how: DamageChange["how"],
    act: string,
    by: string | undefined,
  ): Physical & { readonly changed?: { readonly objectId: string; readonly step: ConditionStep } } {
    const matter = matterOf(world.book, id);
    if (!matter || !steps || heaps.has(id) || factOf(id, "condition")?.status === "sealed")
      return world;
    const before = liveOf(world.book, id, matter);
    const step = stepOn(before.step, steps);
    if (step === before.step) return world;
    const change = {
      cause: PENDING,
      ...(by !== undefined && { by }),
      act,
      thing: id,
      how,
      from: before.step,
      to: step,
    };
    const { book } = world;
    if (step !== "broken")
      return {
        ...world,
        book: {
          ...book,
          live: withEntry(book.live, id, { ...before, step }),
          changes: [...book.changes, change],
        },
        changed: { objectId: id, step },
      };
    const entity = world.state.entities.find(({ objectId }) => objectId === id)!;
    const pieces = derived.pieces.get(id)!;
    const spilled = world.state.entities
      .filter((item) => item.containment?.containerId === id)
      .map(({ objectId }) => objectId as string);
    // The pieces share the mass the thing has now, a mend's included, in the derived proportions.
    const masses = shares(
      before.mass,
      pieces.map((piece) => piece.mass),
    );
    // A piece is built anew: only where the thing lay, never its body, stores or physics. Its
    // stores, food or water, pass whole to the first piece, so nothing is made from nothing.
    const entities = world.state.entities.flatMap((item): Entity[] => {
      if (item.objectId === id)
        return pieces.map((piece, index) => ({
          objectId: decodeOpaqueId(piece.id, "ObjectId"),
          spaceId: entity.spaceId,
          archetypeId: `${PIECE_ARCHETYPE}@1`,
          pose: entity.pose,
          containment: { kind: "object", capacity: 1 },
          ...(index === 0 && entity.resource && { resource: entity.resource }),
        }));
      if (item.containment?.containerId !== id) return [item];
      const { containerId: _container, ...loose } = item.containment;
      return [{ ...item, containment: loose }];
    });
    const state = { ...world.state, entities };
    validateWorldState(state);
    const claimer = book.claims.get(id);
    const allowed = book.allowed.get(id);
    let claims = without(book.claims, (key) => key === id);
    let allowance = without(book.allowed, (key) => key === id);
    let live = without(book.live, (key) => key === id);
    pieces.forEach((piece, index) => {
      if (claimer) claims = claims.set(piece.id, claimer);
      if (allowed) allowance = allowance.set(piece.id, allowed);
      if (masses[index] !== piece.mass)
        live = live.set(piece.id, { step: "whole", mass: masses[index]!, uses: 0 });
    });
    return {
      state,
      possessions: world.possessions.filter(({ objectId }) => objectId !== id),
      book: {
        ...book,
        live,
        bars: without(book.bars, (target, bar) => target === id || bar === id),
        claims,
        allowed: allowance,
        wrecks: withEntry(book.wrecks, id, {
          entity,
          ...(book.live.has(id) && { live: book.live.get(id)! }),
          pieces: pieces.map((piece) => piece.id),
          ...(claimer && { claim: claimer }),
          ...(allowed && { allowed }),
        }),
        changes: [
          ...book.changes,
          {
            ...change,
            pieces: pieces.map((piece) => piece.id),
            ...(spilled.length && { spilled }),
          },
        ],
      },
      changed: { objectId: id, step },
    };
  }

  /**
   * The fallen part `id` lies where it came to rest, in the place and at the position of `spot`,
   * out of anything that held it; what it holds, at any depth, goes with it.
   */
  function settleAt(state: WorldState, id: string, spot: Entity): WorldState {
    const moved = new Set([id]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const item of state.entities) {
        const holder = item.containment?.containerId;
        if (holder && moved.has(holder) && !moved.has(item.objectId)) {
          moved.add(item.objectId);
          grew = true;
        }
      }
    }
    const entities = state.entities.map((item): Entity => {
      if (!moved.has(item.objectId)) return item;
      const placed = { ...item, spaceId: spot.spaceId, pose: spot.pose };
      if (item.objectId !== id || !item.containment?.containerId) return placed;
      const { containerId: _container, ...loose } = item.containment;
      return { ...placed, containment: loose };
    });
    const settled = { ...state, entities };
    validateWorldState(settled);
    return settled;
  }

  /** Whether the part `id` stands: in the world, not carried, fallen, broken or burned to ash. */
  const stands = ({ book, state, possessions }: Physical, id: string) =>
    !book.fallen.has(id) &&
    !book.wrecks.has(id) &&
    state.entities.some(({ objectId }) => objectId === id) &&
    !possessions.some(({ objectId }) => objectId === id);

  /** What came down: each fall in order, and each part a falling one changed. */
  interface Collapse extends Physical {
    readonly falls: readonly { readonly thing: string; readonly place: string }[];
    readonly struck: readonly { readonly objectId: string; readonly step: ConditionStep }[];
  }

  /** A part taken away, and whose doing that was. */
  interface Removal {
    readonly id: string;
    readonly by?: string | undefined;
  }

  /**
   * The structure settles once the `removed` parts are gone: parts left unheld fall one at a time,
   * the first in settling order first, and what each lands on takes a blow. Each fall follows from
   * the removal that caused it: it names the last change that one led to, and whose doing it was.
   */
  function collapse(world: Physical, removed: readonly Removal[], act: string): Collapse {
    let now = world;
    const chains = removed.map(({ id, by }) => ({ by, last: id }));
    let chain = chains[0]!;
    // Every part gone, in the order it went, with the chain it went in.
    const gone = removed.map(({ id }, index) => ({ id, chain: chains[index]! }));
    const falls: Collapse["falls"][number][] = [];
    const struck: Collapse["struck"][number][] = [];
    const standing = (id: string) => stands(now, id);
    const weight = (id: string) => massOf(now.book, id) ?? 0;
    for (
      let part = nextFall(ordered, standing, weight);
      part;
      part = nextFall(ordered, standing, weight)
    ) {
      const { id } = part;
      const { book, state } = now;
      const losses = lossesOf(ordered, part, standing);
      chain = gone.findLast((each) => losses.has(each.id))?.chain ?? chain;
      const { by } = chain;
      const where = landing(ordered, id, standing);
      const spot =
        state.entities.find(({ objectId }) => objectId === where.at) ??
        book.wrecks.get(where.at)!.entity;
      const stood = state.entities.find(({ objectId }) => objectId === id)!;
      now = {
        ...now,
        state: settleAt(state, id, spot),
        book: {
          ...book,
          fallen: withEntry(book.fallen, id, stood),
          changes: [
            ...book.changes,
            {
              cause: PENDING,
              ...(by !== undefined && { by }),
              act,
              thing: id,
              how: "collapse",
              from: "standing",
              to: "fallen",
              after: chain.last,
              ...(where.on && { on: where.on }),
              place: spot.spaceId,
            },
          ],
        },
      };
      falls.push({ thing: id, place: spot.spaceId });
      chain.last = id;
      gone.push({ id, chain });
      const faller = matterOf(now.book, id);
      const under = where.on && matterOf(now.book, where.on);
      if (!where.on || !faller || !under) continue;
      const count = now.book.changes.length;
      const { changed, ...after } = strain(
        now,
        where.on,
        blowSteps(faller, under),
        "blow",
        act,
        by,
      );
      if (!changed) continue;
      struck.push(changed);
      now = {
        ...after,
        book: {
          ...after.book,
          changes: after.book.changes.map((change, index) =>
            index === count ? { ...change, after: id } : change,
          ),
        },
      };
      chain.last = where.on;
      if (!standing(where.on)) gone.push({ id: where.on, chain });
    }
    return { ...now, falls, struck };
  }

  /** What would fall or be struck were the standing parts among `ids` burned away. */
  function downWithout(world: Physical, ids: readonly string[]): string[] {
    const parts = ordered.filter(({ id }) => ids.includes(id) && stands(world, id));
    if (!parts.length) return [];
    let { wrecks } = world.book;
    for (const { id } of parts) {
      const entity = world.state.entities.find(({ objectId }) => objectId === id)!;
      wrecks = withEntry(wrecks, id, { entity, pieces: [], ash: true });
    }
    const gone = { ...world, book: { ...world.book, wrecks } };
    const { book } = collapse(gone, parts, "burn");
    return book.changes.slice(world.book.changes.length).map(({ thing }) => thing);
  }

  /** Whether a change is a fire's: what it burned, or what came down after that. */
  function byFire(changes: Book["changes"], change: Book["changes"][number]): boolean {
    if (change.how === "fire") return true;
    if (change.after === undefined) return false;
    const before = changes
      .slice(0, changes.indexOf(change))
      .findLast(({ cause, thing }) => cause === change.cause && thing === change.after);
    return !!before && byFire(changes, before);
  }

  /**
   * The thing `objectId` burned to ash where it is: what it held lies loose, nothing bars or is
   * barred by it, and the world's owner can put it back as it was before it caught.
   */
  function burnAway(world: Physical, { objectId: id, by, ashGrams }: BurnedThing, act: string) {
    const { book } = world;
    const entity = world.state.entities.find(({ objectId }) => objectId === id)!;
    const live = book.live.get(id);
    const claim = book.claims.get(id);
    const allowed = book.allowed.get(id);
    const spilled: string[] = [];
    const entities = world.state.entities.map((item): Entity => {
      if (item.containment?.containerId !== id) return item;
      spilled.push(item.objectId);
      const { containerId: _container, ...loose } = item.containment;
      return { ...item, containment: loose };
    });
    const step = live?.step ?? authoredStep(factOf(id, "condition")?.value);
    return {
      ...world,
      state: spilled.length ? { ...world.state, entities } : world.state,
      book: {
        ...book,
        ...(ashGrams !== undefined && {
          live: withEntry(book.live, id, { step, mass: ashGrams, uses: 0 }),
        }),
        bars: without(book.bars, (target, bar) => target === id || bar === id),
        wrecks: withEntry(book.wrecks, id, {
          entity,
          ...(live && { live }),
          pieces: [],
          ash: true as const,
          ...(claim && { claim }),
          ...(allowed && { allowed }),
        }),
        changes: [
          ...book.changes,
          {
            cause: PENDING,
            ...(by && { by }),
            act,
            thing: id,
            how: "fire" as const,
            from: step,
            to: "ash",
            ...(spilled.length && { spilled }),
          },
        ],
      },
    };
  }

  /** Every piece `id`'s break left and every piece those left in turn. */
  function piecesFrom(book: Book, id: string): string[] {
    const wreck = book.wrecks.get(id);
    return wreck ? wreck.pieces.flatMap((piece) => [piece, ...piecesFrom(book, piece)]) : [];
  }

  /** Put the broken thing `id` back as it was before it broke; its remaining pieces go. */
  function putBack(world: Physical, id: string, by: string): Physical {
    const { book } = world;
    const wreck = book.wrecks.get(id)!;
    const gone = new Set([id, ...piecesFrom(book, id)]);
    const container = wreck.entity.containment?.containerId;
    const kept = world.state.entities.filter(({ objectId }) => !gone.has(objectId));
    // It goes back into what held it only if that is still there, where it was, has room and is
    // not carried, nor anything around it; otherwise it lies loose where it broke.
    const holder = kept.find(({ objectId }) => objectId === container);
    const around: string[] = [];
    for (
      let at = holder;
      at && !around.includes(at.objectId);
      at = kept.find(({ objectId }) => objectId === at!.containment?.containerId)
    )
      around.push(at.objectId);
    const room =
      holder?.containment &&
      holder.spaceId === wreck.entity.spaceId &&
      around.every((at) => !world.possessions.some(({ objectId }) => objectId === at)) &&
      kept.filter((item) => item.containment?.containerId === container).length <
        holder.containment.capacity;
    const loose = (() => {
      if (!container) return wreck.entity;
      const { containerId: _container, ...free } = wreck.entity.containment!;
      return { ...wreck.entity, containment: free };
    })();
    const live = wreck.live
      ? withEntry(
          without(book.live, (key) => gone.has(key)),
          id,
          wreck.live,
        )
      : without(book.live, (key) => gone.has(key));
    // In a carrying world it must fit there by size and mass as things are now, else it is loose.
    const fits =
      room &&
      !(
        policy.carrying &&
        fitDenial(
          { ...policy, facts: liveFacts({ ...book, live }) },
          { ...world.state, entities: [...kept, loose] },
          decodeOpaqueId(id, "ObjectId"),
          decodeOpaqueId(container!, "ObjectId"),
        )
      );
    const entity = fits ? wreck.entity : loose;
    const state = { ...world.state, entities: [...kept, entity] };
    validateWorldState(state);
    const keep = (key: string) => !gone.has(key) || key === id;
    return {
      state,
      possessions: world.possessions.filter(({ objectId }) => !gone.has(objectId)),
      book: {
        ...book,
        live,
        bars: without(book.bars, (target, bar) => !keep(target) || !keep(bar)),
        // Its claim and the claimer's allowances come back with it.
        claims: wreck.claim
          ? withEntry(
              without(book.claims, (key) => !keep(key)),
              id,
              wreck.claim,
            )
          : without(book.claims, (key) => !keep(key)),
        allowed: wreck.allowed
          ? withEntry(
              without(book.allowed, (key) => !keep(key)),
              id,
              wreck.allowed,
            )
          : without(book.allowed, (key) => !keep(key)),
        wrecks: without(book.wrecks, (key) => gone.has(key)),
        changes: [
          ...book.changes,
          {
            cause: PENDING,
            by,
            act: "restore",
            thing: id,
            how: "restore",
            from: "broken",
            to: wreck.live?.step ?? authoredStep(factOf(id, "condition")?.value),
          },
        ],
      },
    };
  }

  /** The book's facts: each changed thing's live condition and mass in place of the pack's. */
  const factsOfBook = new WeakMap<Book, readonly PlainFactRecord[]>();
  function liveFacts(book: Book): readonly PlainFactRecord[] {
    const ash = [...book.wrecks].some(([, wreck]) => wreck.ash);
    if (!book.live.size && !ash) return policy.facts ?? [];
    const known = factsOfBook.get(book);
    if (known) return known;
    // Ash keeps its mass alone: it is no longer whole, nor made of what burned.
    const kept = (policy.facts ?? []).filter(
      ({ subject, fact }) =>
        !isAsh(book, subject) || !["condition", "material", "size"].includes(fact),
    );
    const facts: PlainFactRecord[] = kept.map((entry) => {
      const live = book.live.get(entry.subject);
      if (!live) return entry;
      if (entry.fact === "mass") return { ...entry, value: live.mass };
      if (entry.fact === "condition" && (live.mended || live.step !== authoredStep(entry.value)))
        return { ...entry, value: conditionValue(live.step, !!live.mended) };
      return entry;
    });
    for (const [subject, live] of book.live)
      if (
        !isAsh(book, subject) &&
        !factOf(subject, "condition") &&
        (live.mended || live.step !== "whole")
      )
        facts.push({
          subject,
          fact: "condition",
          status: "confirmed",
          value: conditionValue(live.step, !!live.mended),
        });
    factsOfBook.set(book, facts);
    return facts;
  }

  /** Why a visitor cannot take `name` among the game's places, things and other visitors. */
  function nameRefusal(name: unknown, others: readonly GameVisitor[] = []): Refusal | undefined {
    if (
      typeof name !== "string" ||
      !name.trim() ||
      name.length > 64 ||
      name.includes("\u0000") ||
      !name.isWellFormed()
    )
      return refuse("name-invalid");
    const key = name.trim().toLowerCase();
    if (taken.includes(key) || others.some((other) => other.name?.toLowerCase() === key))
      return refuse("name-taken");
    return undefined;
  }

  // Each session answers for one visitor of its table.
  const tables = new WeakMap<PrivateGameSession, Table>();
  // The visitor whose view a contested act's replay collects after every turn; none otherwise.
  let collecting: string | undefined;
  // Set while a stored journal is replayed: a recall the game accepted before a rule tightened
  // still replays as it was played.
  let replaying = false;

  /** Why a player who agrees to `agree` may not start or join: harm needs everyone's yes. */
  function agreement(agree: readonly string[] | undefined): Refusal | undefined {
    return policy.game?.harm && !agree?.includes("harm") ? refuse("harm-not-agreed") : undefined;
  }
  const agreed = (agree: readonly string[] | undefined) =>
    policy.game?.harm && agree?.includes("harm") ? { agreed: ["harm" as const] } : {};

  /**
   * A table for `guestId`'s new or restored game: `turns` when given, else its first turn, holding
   * `shuffled` when the game has holdings. Only `start` deals a new game; a restore deals again
   * where its journal says.
   */
  function open(
    {
      gameId,
      guestId,
      name,
      agreed: agree,
    }: Guest & { readonly name?: string; readonly agreed?: readonly string[] },
    turns?: Turn[],
    shuffled?: { readonly deal: DealStart; readonly pile: readonly string[] },
  ) {
    if (policy.game?.expedition) throw new Error("Use the expedition session for this game");
    if (policy.game?.cave) throw new Error("Use the cave session for this game");
    decodeOpaqueId(gameId, "GameId");
    const table: Table = {
      gameId,
      turns: turns ?? [
        {
          ...origin,
          places: new Map([[guestId, firstPlace]]),
          ...(shuffled && {
            holdings: dealTo(
              { hands: new Map(), pile: shuffled.pile },
              guestId,
              holdingRules!.deal,
            ),
          }),
        },
      ],
      journal: [
        {
          kind: "started",
          gameId,
          guestId,
          ...(name !== undefined && { name }),
          ...agreed(agree),
          ...(shuffled && { deal: shuffled.deal }),
        },
      ],
      costs: [],
      verdicts: new Map(),
      withdrawn: new Map(),
      members: [],
      shared: false,
      charges: 0,
    };
    // A table opened at given turns only looks ahead or back; a new one begins.
    if (!turns) greet(table, guestId, 1);
    session(table, guestId, name, 1);
    return table;
  }

  const stood = new WeakMap<Turn, WorldState>();
  /** The state of the table's latest turn, each character where its day or a fetch puts it. */
  function latestState({ turns, journal }: Pick<Table, "turns" | "journal">): WorldState {
    const turn = turns.at(-1)!;
    let placed = stood.get(turn);
    if (!placed) {
      const { places } = wordOf(turns, journal, turns.length - 1).state;
      stood.set(turn, (placed = placedCharacters(turn.state, places)));
    }
    return placed;
  }
  /** The table's latest turn, as its rows hold it. */
  function latest(table: Table): GameMoment {
    const { possessions, elements } = table.turns.at(-1)!;
    return { state: latestState(table), possessions, elements };
  }
  /** The table's rows, moved to the turn `at`. */
  function worldAt(table: Table, at: GameMoment): GameWorld {
    table.began ??= latest(table);
    table.world ??= new GameWorld(state, table.began);
    return table.world.move(at);
  }

  /** Whoever comes to a place a fire already reaches takes in its light, smoke and sound. */
  function greet(
    { turns, journal }: Pick<Table, "turns" | "journal">,
    guestId: string,
    cause: number,
  ) {
    const top = turns.at(-1)!;
    if (!elementsOf || !top.elements) return;
    const at = top.places.get(guestId)!;
    for (const cue of fireCues(
      elementsOf,
      top.elements,
      whereabouts(top),
      policy.spaces,
      at,
      bodySensed,
    ))
      journal.push({
        kind: "perception",
        cause,
        for: guestId,
        perception: { kind: "fire", ...cue },
      });
  }

  /** The table's active turns (its first is the origin) and whether the game is finished. */
  function standing({ turns }: Table): GameStanding {
    const active = turns.length - 1;
    return {
      turns: active,
      finished: finishedGame(active, turns[active]!.outcome),
    };
  }

  /** Why nobody more may join a game with `members`, finished or not, under `name`. */
  function admission(
    members: readonly GameVisitor[],
    finished: boolean,
    name: string | undefined,
  ): Refusal | undefined {
    if (maximum === 1) return refuse("single-visitor");
    // A finished game says so even when every seat is taken, as the store does.
    if (finished) return refuse("game-finished");
    if (members.length >= maximum) return refuse("game-full");
    return name === undefined ? undefined : nameRefusal(name, members);
  }
  const seatRefusal = (table: Table, name: string | undefined) =>
    admission(table.members, standing(table).finished, name);

  /** The joiner stands at the entry with nothing carried, found or remembered. */
  function enter(
    table: Table,
    guestId: string,
    name: string | undefined,
    agree?: readonly string[],
  ) {
    if (
      table.journal.some(
        (entry) =>
          (entry.kind === "started" || entry.kind === "joined") && entry.guestId === guestId,
      )
    )
      throw new Error("Guest already in this game");
    // Check the issued id before the shared record or turn changes.
    decodeOpaqueId(guestId, "WorldPersonaId");
    // From the first join on, every action names who did it, the starter's earlier ones too.
    if (!table.shared) {
      table.shared = true;
      const starter = table.members[0]!.guestId;
      table.journal.forEach((entry, index) => {
        if (
          (entry.kind === "action" || entry.kind === "hint-request" || entry.kind === "point") &&
          entry.by === undefined
        )
          table.journal[index] = { ...entry, by: starter };
      });
    }
    const top = table.turns.pop()!;
    const sat = seated(top, guestId);
    table.turns.push(
      settle(
        top.holdings
          ? { ...sat, holdings: dealTo(top.holdings, guestId, holdingRules!.deal) }
          : sat,
        true,
      ),
    );
    const position = table.journal.push({
      kind: "joined",
      guestId,
      ...(name !== undefined && { name }),
      ...agreed(agree),
    });
    const person = personOf({
      ...(name !== undefined && { name }),
      ordinal: ordinalOf(table.journal, guestId),
    });
    if (placeLight(policy, firstPlace, top) !== "dark")
      for (const member of table.members)
        if (top.places.get(member.guestId) === firstPlace)
          table.journal.push({
            kind: "perception",
            cause: position,
            for: member.guestId,
            perception: { kind: "arrived", person },
          });
    greet(table, guestId, position);
    return session(table, guestId, name, position);
  }

  /** A place's or thing's name as a sentence reads it: "the Hammer", or a proper name bare. */
  function reading(named: {
    readonly name: string;
    readonly proper?: true;
    readonly article?: string;
  }) {
    const { proper, article } = nameReading(named);
    return proper ? named.name : `${article ?? "the"} ${named.name}`;
  }
  /** A pour or hold the elements turn down, in words naming the things by their names. */
  function elementRefusal(code: Exclude<ElementRefusal, "upholds">, act: ElementAct) {
    const other = act.kind === "pour" ? act.into : act.targetId;
    const refusal = elementRefusalReason(
      code,
      act.kind,
      reading(entityOf(act.objectId)!),
      other === undefined ? undefined : reading(entityOf(other)!),
    );
    return { ok: false, ...refusal } as const;
  }

  /**
   * `now` with the thing `objectId`, and everything inside it, back where the seed had it: in its
   * seed container when that still lies there, unheld, with room and (carrying) where it fits, and
   * loose otherwise.
   */
  function recalled(
    now: WorldState,
    possessions: MobilityState["possessions"],
    objectId: string,
    book: Book,
  ): WorldState | undefined {
    const seed = state.entities.find((entity) => entity.objectId === objectId);
    if (!seed) return undefined;
    const moving = new Set([objectId]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const entity of now.entities) {
        const parent = entity.containment?.containerId;
        if (parent && moving.has(parent) && !moving.has(entity.objectId)) {
          moving.add(entity.objectId);
          grew = true;
        }
      }
    }
    // A thing that must stay in its room, or a binding that keeps it there, holds the whole call.
    const archetypes = policy.mobility?.archetypes ?? [];
    const bindings = policy.mobility?.bindings ?? [];
    const stays = (entity: WorldState["entities"][number]) => {
      const kind = entity.archetypeId.split("@")[0]!;
      return (
        archetypes.find(({ id }) => id === kind)?.mobility !== "world" ||
        bindings.some(
          ({ scopeType, scopeId, rules }) =>
            ((scopeType === "archetype" && scopeId === kind) ||
              (scopeType === "object" && scopeId === entity.objectId)) &&
            rules.crossSpace === "deny",
        )
      );
    };
    if (
      now.entities.some(
        (entity) => moving.has(entity.objectId) && entity.spaceId !== seed.spaceId && stays(entity),
      )
    )
      return undefined;
    const home = seed.containment?.containerId;
    const container = now.entities.find((entity) => entity.objectId === home);
    // The seed container and every container around it lie loose, not carried or moving.
    const around: string[] = [];
    for (
      let at = container;
      at && !around.includes(at.objectId);
      at = now.entities.find(({ objectId }) => objectId === at!.containment?.containerId)
    )
      around.push(at.objectId);
    const fits =
      home !== undefined &&
      container?.containment !== undefined &&
      container.spaceId === seed.spaceId &&
      around.every((id) => !moving.has(id) && !possessions.some((held) => held.objectId === id)) &&
      now.entities.filter((entity) => entity.containment?.containerId === home).length <
        container.containment.capacity &&
      // In a carrying world it must fit by size and mass too, else it returns loose.
      !(
        policy.carrying &&
        fitDenial(
          { ...policy, facts: liveFacts(book) },
          now,
          decodeOpaqueId(objectId, "ObjectId"),
          home,
        )
      );
    const entities = now.entities.map((entity) => {
      if (!moving.has(entity.objectId)) return entity;
      const { locationId: _location, movement: _route, ...item } = entity;
      if (entity.objectId !== objectId) return { ...item, spaceId: seed.spaceId, pose: seed.pose };
      const placed = { ...item, spaceId: seed.spaceId, pose: seed.pose };
      if (seed.locationId !== undefined) Object.assign(placed, { locationId: seed.locationId });
      if (!entity.containment) return placed;
      const { containerId: _container, ...loose } = entity.containment;
      return {
        ...placed,
        containment: fits ? { ...loose, containerId: home } : loose,
      };
    });
    const next = { ...now, entities };
    try {
      validateWorldState(next);
    } catch {
      return undefined;
    }
    return next;
  }

  /**
   * `turn` with who last carried each thing brought up to date, and `recalled` forgotten: a thing
   * inside a carried container is carried too. Once the game is shared, a visitor who holds a
   * hidden thing that everyone could see by name, shown and in the light where they stand, has
   * found it; in the dark, or in its hiding room, holding it finds nothing. A hidden thing a
   * visitor carried that lies outside its seed room is `shown`: in the light everyone sees it.
   */
  function settle(turn: Turn, shared: boolean, recalled?: ObjectId): Turn {
    const carried = new Map(turn.carried);
    if (recalled !== undefined) carried.delete(recalled);
    let { senses } = turn;
    const heldBy = new Map<string, WorldPersonaId>();
    for (const { objectId, holder } of turn.possessions)
      if (holder.kind === "persona") heldBy.set(objectId, holder.personaId);
    const entities = new Map(turn.state.entities.map((entity) => [entity.objectId, entity]));
    // The visitor carrying a thing: holding it, or a container around it.
    const carrier = (objectId: ObjectId) => {
      const seen = new Set<string>();
      for (let at = entities.get(objectId); at && !seen.has(at.objectId); ) {
        const by = heldBy.get(at.objectId);
        if (by !== undefined) return by;
        seen.add(at.objectId);
        const container = at.containment?.containerId;
        at = container === undefined ? undefined : entities.get(container);
      }
      return heldBy.get(objectId);
    };
    const wasShown = new Set<string>(turn.senses.shown ?? []);
    for (const objectId of new Set([...heldBy.keys(), ...entities.keys()] as ObjectId[])) {
      const by = carrier(objectId);
      if (by === undefined) continue;
      carried.set(objectId, by);
      const place = turn.places.get(by);
      if (
        shared &&
        wasShown.has(objectId) &&
        place !== undefined &&
        !visitorDark(policy, place, turn.state, senses)
      )
        senses = replayVisitorSense(senses, { kind: "discovered", personaId: by, objectId });
    }
    const shown = shared
      ? visitorItemsOf(policy, carried.keys()).flatMap(({ id, discoverBy }) => {
          if (!discoverBy) return [];
          const seed = state.entities.find(({ objectId }) => objectId === id);
          const now = turn.state.entities.find(({ objectId }) => objectId === id);
          return seed && now && now.spaceId !== seed.spaceId ? [now.objectId] : [];
        })
      : [];
    const was = senses.shown ?? [];
    if (shown.length !== was.length || shown.some((id, index) => id !== was[index])) {
      const { shown: _was, ...rest } = senses;
      senses = shown.length ? { ...rest, shown } : rest;
    }
    const { carried: _carried, ...rest } = turn;
    return {
      ...rest,
      senses,
      ...(carried.size > 0 && { carried }),
      ...(shared && { shared: true as const }),
    };
  }

  /**
   * `turn` with `guestId` newly at the first place. A seat freed by a departure starts fresh: the
   * departed visitor's know-how and tiredness stay on their last view, never on whoever takes it.
   */
  function seated(turn: Turn, guestId: string): Turn {
    const knows = new Map(turn.knows);
    knows.delete(holderOf({ guestId }));
    const tired = new Map(turn.tired);
    tired.delete(guestId);
    return { ...turn, places: new Map(turn.places).set(guestId, firstPlace), knows, tired };
  }
  /**
   * The present visitor `guestId` leaves without taking a turn: what they held lies where they
   * stood, their finds and remembered passages go, and their seat frees.
   */
  /** A thing as the visitor `guestId` knows it at `turn`, as the feed reads it: or "something". */
  function thingFor(guestId: string, id: string, turn: Turn) {
    const item = entityOf(id);
    const place = turn.places.get(guestId);
    const lit = place !== undefined && !visitorDark(policy, place, turn.state, turn.senses);
    const knower = { personaId: decodeOpaqueId(guestId, "WorldPersonaId"), senses: turn.senses };
    const view = item && visitorItem(policy, knower, item, lit);
    return view ? called(view) : "something";
  }
  function depart(table: Table, guestId: string, by?: string) {
    const index = table.members.findIndex((member) => member.guestId === guestId);
    const { personaId } = table.members[index]!;
    const standing = wordOf(table.turns, table.journal, table.turns.length - 1).state.places;
    const top = table.turns.pop()!;
    const spaceId = top.places.get(guestId)!;
    const places = new Map(top.places);
    places.delete(guestId);
    // What the leaver held is set down where they stood, and so is a thing they bore with another.
    const helping = top.helping ?? NO_HELP;
    const leaver = personOf(table.members[index]!);
    const told: { readonly for: string; readonly text: string }[] = [];
    let possessions = top.possessions.filter(
      ({ holder }) => holder.kind !== "persona" || holder.personaId !== personaId,
    );
    for (const lift of helping.lifts) {
      const other =
        lift.holder === guestId ? lift.partner : isGuest(lift.partner, guestId) && lift.holder;
      if (!other) continue;
      possessions = possessions.filter(({ objectId }) => objectId !== lift.objectId);
      if (typeof other === "string" || "guestId" in other) {
        const partner = typeof other === "string" ? other : other.guestId;
        told.push({
          for: partner,
          text: `${leaver.name} left: ${thingFor(partner, lift.objectId, top)} is set down.`,
        });
      }
    }
    for (const hold of helping.holds) {
      if (isGuest(hold.by, guestId) && places.has(hold.for))
        told.push({
          for: hold.for,
          text: `${leaver.name} left: ${thingFor(hold.for, hold.objectId, top)} is set down.`,
        });
      // What another held for the leaver is theirs no longer to keep: it is set down too.
      if (hold.for !== guestId) continue;
      possessions = possessions.filter(({ objectId }) => objectId !== hold.objectId);
      if ("guestId" in hold.by && places.has(hold.by.guestId))
        told.push({
          for: hold.by.guestId,
          text: `${leaver.name} left: ${thingFor(hold.by.guestId, hold.objectId, top)} is set down.`,
        });
    }
    const turn: Turn = settle(
      {
        ...top,
        ...(top.aboard && {
          aboard: new Map([...top.aboard].filter(([guest]) => guest !== guestId)),
        }),
        places,
        possessions,
        helping: settleHelp(withoutGuest(helping, guestId), places, possessions, (id) =>
          standing.get(id),
        ),
        senses: {
          ...top.senses,
          discoveries: top.senses.discoveries.filter((found) => found.personaId !== personaId),
          crossings: top.senses.crossings.filter((crossing) => crossing.personaId !== personaId),
        },
        ...(top.holdings && { holdings: returnHand(top.holdings, guestId) }),
      },
      true,
    );
    table.turns.push(turn);
    const cause = table.journal.push({
      kind: "left",
      guestId,
      ...(by !== undefined && { by }),
    });
    for (const { for: other, text } of told)
      table.journal.push({
        kind: "perception",
        cause,
        for: other,
        perception: { kind: "act", person: leaver, text },
      });
    const [member] = table.members.splice(index, 1);
    member!.depart(turn, spaceId);
    for (const other of table.members) {
      other.forget();
      if (!table.quiet) other.observe();
    }
  }

  function session(
    table: Table,
    guestId: string,
    name: string | undefined,
    position: number,
  ): Member {
    const { gameId, turns, journal, costs, verdicts, members } = table;
    const personaId = decodeOpaqueId(guestId, "WorldPersonaId");
    const ordinal = ordinalOf(journal, guestId);
    const self = personOf({ ...(name !== undefined && { name }), ordinal });
    let seen = observations();
    // Each seat's issued handles, kept so every answer and scene of one turn agree on them.
    const handles = new WeakMap<
      Seat,
      {
        readonly issued: ReadonlyMap<string, ObjectId>;
        readonly lost: ReadonlySet<string>;
      }
    >();
    let rooms = visitedRooms(policy);
    let level: Hint["level"] = "nudge";
    let route: GameAction[] | undefined;
    let pending: GameAction | undefined;
    function progress() {
      pending = undefined;
      level = "nudge";
    }
    const together = () => table.shared;
    // Once the visitor has left: the turn they left at, the place they stood and who stood there.
    let departed:
      | {
          readonly turn: Turn;
          readonly spaceId: SpaceId;
          readonly people: readonly PrivateGamePerson[];
          /** What the characters believed, and where they stood, when the visitor left. */
          readonly word: Word;
        }
      | undefined;
    const gone = () => ({ code: "left", reason: refusals.left });
    function hint(verdict?: HintVerdict): HintResult {
      // A hint refusal has no code for this; its reason says why.
      if (departed) return { refusal: { code: "no-hint", reason: refusals.left } };
      const asked: { used?: HintVerdict } = {};
      const judge = (screen: HintScreen) => {
        const known = verdicts.get(screen.key);
        if (known !== undefined) return known;
        if (verdict?.key !== screen.key || typeof verdict.reveals !== "boolean") return undefined;
        asked.used = { key: verdict.key, reveals: verdict.reveals };
        return verdict.reveals;
      };
      // Explore from this visitor's place alone, the other visitors' holdings still held.
      const next = () => {
        route ??= shortestWalkthrough(
          policy,
          () =>
            open(
              { gameId, guestId },
              turns.map((turn) => ({
                ...turn,
                places: new Map([[guestId, turn.places.get(guestId) ?? firstPlace]]),
                ...(turn.actor !== undefined && { actor: guestId }),
              })),
            ).members[0]!.session,
        );
        return route?.[0];
      };
      const result = selectHint(policy, seen, read(), current().earned, level, next, judge);
      if ("refusal" in result) return result;
      const { cost } = result.hint;
      if (!Number.isSafeInteger(table.charges + cost))
        return {
          refusal: {
            code: "no-hint",
            reason: "The hint cost exceeds the score range.",
          },
        };
      const { used } = asked;
      if (used) verdicts.set(used.key, used.reveals);
      const cause = journal.push({
        kind: "hint-request",
        ...(used && { screen: used }),
        ...(together() && { by: guestId }),
      });
      journal.push({ kind: "hint", cause, ...result.hint });
      costs.push({ cause, cost });
      table.charges += cost;
      pending = route?.[0];
      level = level === "nudge" ? "pointer" : "answer";
      return result;
    }
    const seats = new WeakMap<Turn, Seat>();
    // The shared turn of this visitor's last recorded action or arrival, so that replay
    // reproduces it, and one to decide against instead of the latest.
    let lastSeen = turns.length - 1;
    let viewing: number | undefined;
    /**
     * Whether `input` repeats the act this visitor was warned would bring parts down: their latest
     * act or warning in the journal, since any undo or start over, is that warning.
     */
    function heeding(input: GameAction) {
      const starter = journal[0]?.kind === "started" ? journal[0].guestId : guestId;
      for (let index = journal.length - 1; index >= 0; index--) {
        const entry = journal[index]!;
        if (entry.kind === "undo" || entry.kind === "start-over") return false;
        if (entry.kind !== "action" && entry.kind !== "warned") continue;
        if ((entry.by ?? starter) !== guestId) continue;
        return (
          entry.kind === "warned" && bytesEqual(canonicalBytes(entry.action), canonicalBytes(input))
        );
      }
      return false;
    }
    function current(): Seat {
      // A visitor who left keeps their last view, but never of a thing deleted since.
      if (departed && table.withdrawn.size)
        departed = {
          ...departed,
          turn: [...table.withdrawn.keys()].reduce(withoutBrought, departed.turn),
        };
      const turn =
        viewing !== undefined ? turns[viewing]! : (departed?.turn ?? turns[turns.length - 1]!);
      let seat = seats.get(turn);
      if (!seat) {
        const { places, ...shared } = turn;
        seat = {
          ...shared,
          // Each character where its day or a fetch puts it, for looking, targeting and acting.
          state:
            viewing === undefined && !departed
              ? latestState(table)
              : placedCharacters(shared.state, word().state.places),
          spaceId: places.get(guestId) ?? departed!.spaceId,
        };
        seats.set(turn, seat);
      }
      return seat;
    }
    /**
     * What the characters believe, and where they stand, at the turn viewed: for a visitor who
     * left, as it was when they left.
     */
    const word = () =>
      viewing === undefined && departed
        ? departed.word
        : wordOf(turns, journal, viewing ?? turns.length - 1);
    const standsAt = (character: PrivateGameCharacter) => word().state.places.get(character.id);
    /** A character here, or why the visitor cannot reach it from `spaceId`. */
    function characterHere(characterId: string, spaceId: string) {
      const character = characters.find(({ id }) => id === characterId);
      if (!character) return unknownCharacter;
      if (standsAt(character) !== spaceId)
        return {
          ok: false,
          code: "not-present",
          reason: `${capitalized(called(entityOf(character.id)!))} is not here.`,
        } as const;
      return { ok: true, character } as const;
    }
    /** A character guarding its things, here in the light, lets no one take them, alone or helped. */
    function guardedHere(objectId: string, { spaceId, state, senses }: Seat) {
      const keeper = characters.find(({ id }) => id === ownerOf(objectId));
      if (
        !keeper ||
        standsAt(keeper) !== spaceId ||
        !word().state.minds.get(keeper.id)?.guarding ||
        visitorDark(policy, spaceId, state, senses)
      )
        return undefined;
      return {
        ok: false,
        code: "guarded",
        reason: `${capitalized(called(entityOf(keeper.id)!))} guards ${known(objectId).name} and will not let you take it.`,
      } as const;
    }
    /** The acts the rules let `character` take on this visitor at `spaceId`. */
    function actsOffered(
      character: PrivateGameCharacter,
      spaceId: string,
      state: WorldState,
      senses: VisitorSenses,
    ) {
      return offeredActs(
        characters,
        word().state,
        character,
        { face: self.id, height, othersHere: others(spaceId).length > 0 },
        !visitorDark(policy, spaceId, state, senses),
      );
    }
    /** The other visitors standing at `spaceId` in the turn viewed, with their join index. */
    function others(spaceId: string) {
      const { places } = turns[viewing ?? turns.length - 1]!;
      return members.filter(
        (member) => member.guestId !== guestId && places.get(member.guestId) === spaceId,
      );
    }
    /** Another visitor by handle, or why they cannot be addressed from `spaceId`. */
    function addressee(handle: string, spaceId: string) {
      const member = members.find(
        (member) => member.guestId !== guestId && personOf(member).id === handle,
      );
      if (!member)
        return {
          ok: false,
          code: "unknown-character",
          reason: "No one here answers to that name.",
        } as const;
      if (!others(spaceId).includes(member))
        return {
          ok: false,
          code: "not-present",
          reason: "Choose another visitor in this room.",
        } as const;
      return {
        ok: true,
        member,
        person: personOf(member),
      } as const;
    }
    function publicId(id: string) {
      const { spaceId, state, senses } = current();
      const item = entityOf(id);
      if (!item?.discoverBy && !item?.group) return decodeOpaqueId(id, "ObjectId");
      // Only a discovered individual can have been held or scored.
      return visitorItem(
        policy,
        { personaId, senses },
        item,
        !visitorDark(policy, spaceId, state, senses),
      )!.id;
    }
    // Resolve handles while the player can still distinguish the targets.
    function publicEvent<E extends GameFact | RefereeEvent>(event: E): E;
    function publicEvent(event: GameFact | RefereeEvent): GameFact | RefereeEvent {
      if (event.kind === "referee") return event;
      if (event.kind === "put")
        return {
          ...event,
          objectId: publicId(event.objectId),
          containerId: publicId(event.containerId),
        };
      if ("objectId" in event) return { ...event, objectId: publicId(event.objectId) };
      if ("targetId" in event) return { ...event, targetId: publicId(event.targetId) };
      return event;
    }
    // One entry per carried thing, each read as its `look.entities` entry did;
    // grouped things share their group's handle, name and description.
    function carried(): GameAnswer["inventory"] {
      const { spaceId, state, possessions, senses } = current();
      const lit = !visitorDark(policy, spaceId, state, senses);
      const entries: GameAnswer["inventory"][number][] = [];
      for (const id of visitorInventory(possessions, personaId)) {
        const item = entityOf(id);
        if (!item) continue;
        const view = visitorItem(policy, { personaId, senses }, item, lit);
        if (!view) continue;
        const entity = state.entities.find((entity) => entity.objectId === id);
        const description =
          item.group && lit
            ? view.description
            : view.description + describeUseCondition(entity?.useCondition);
        entries.push({
          ...view,
          description,
          ...(item.light && {
            lit: senses.burning.some((id) => id === item.id),
          }),
        });
      }
      return entries;
    }
    /** The points credited to this visitor, each cause at their own position. */
    function why() {
      const { starter, at } = ownJournal(journal, guestId);
      return clonePlain(
        current()
          .earned.filter((point) => (point.by ?? starter) === guestId)
          .map((point) => ({ ...point, cause: at(point.cause)! })),
      );
    }
    // Each light source in view says whether it burns, under the handle look shows it by; a thing
    // in an open container is in view too and says what holds it; in the dark, the exits the
    // visitor can still take.
    function seenLook(
      // The turn's own policy, as its fastenings leave each lid.
      policy: ReturnType<typeof seenPolicy>,
      look: VisitorLook,
      spaceId: SpaceId,
      state: WorldState,
      possessions: MobilityState["possessions"],
      senses: VisitorSenses,
    ): GameAnswer["look"] {
      if (!look.ok) return look;
      const visitor = { personaId, senses };
      const dark = visitorDark(policy, spaceId, state, senses);
      const here = new Map(
        state.entities
          .filter(
            (entity) =>
              entity.spaceId === spaceId &&
              (!entity.lifecycle || entity.lifecycle.status === "active") &&
              !possessions.some(({ objectId }) => objectId === entity.objectId),
          )
          .map((entity) => [entity.objectId as string, entity]),
      );
      // A group's handle burns when any of its lights here does.
      const lights = new Map<string, boolean>();
      for (const item of visitorItemsOf(policy, here.keys())) {
        const entity = here.get(item.id);
        if (!item.light || !entity) continue;
        const view = visitorItem(policy, visitor, item, true);
        if (!view) continue;
        const burns = senses.burning.some((id) => id === item.id);
        lights.set(view.id, (lights.get(view.id) ?? false) || burns);
      }
      // lookAsVisitor lists only loose things. One in an open container is in view by the rule
      // reach uses, once for each holder: a group's members elsewhere never hide where one lies.
      type Entry = Extract<GameAnswer["look"], { ok: true }>["entities"][number];
      const placed = (id: string, holderId?: string) => JSON.stringify([id, holderId]);
      const shown = new Set<string>(look.entities.map(({ id }) => placed(id)));
      const contained: Entry[] = [];
      const inView = visitorInView(policy, { state, possessions }, { personaId }, spaceId);
      // How this answer names a thing in view. The dark leaves only what the visitor carries and
      // an ungrouped light in an open container.
      const nameOf = (item: (typeof policy.entities)[number]) => {
        const seen = inView?.get(item.id);
        if (!seen || (dark && !seen.held && (seen.loose || !item.light || item.group))) return;
        return visitorItem(policy, visitor, item, !dark);
      };
      for (const item of visitorItemsOf(policy, inView?.keys() ?? [])) {
        const seen = inView?.get(item.id);
        if (!seen || seen.loose || seen.held) continue;
        const view = nameOf(item);
        if (!view) continue;
        const parent = seen.entity.containment?.containerId;
        const holder = entityOf(parent);
        const shows = holder ? nameOf(holder) : undefined;
        if (shown.has(placed(view.id, shows?.id))) continue;
        shown.add(placed(view.id, shows?.id));
        // Its name as the pack reads it: the holder's own, or none for a group's.
        const reading = shows?.name === holder?.name ? nameReading(holder!) : {};
        contained.push({
          ...view,
          // A group reads as its group, as look's own entries do.
          ...(!item.group && {
            description: view.description + describeUseCondition(seen.entity.useCondition),
          }),
          ...(shows && { container: { id: shows.id, name: shows.name, ...reading } }),
        });
      }
      const entities = [...look.entities, ...contained].map((entity) =>
        lights.has(entity.id) ? { ...entity, lit: lights.get(entity.id)! } : entity,
      );
      if (!dark) return { ...look, entities };
      const room = policy.spaces.find(({ id }) => id === spaceId)!;
      const exits = room.exits
        .filter(
          (exit) => exit.lit || remembersVisitorExit(policy, { personaId, senses }, room, exit),
        )
        .map(({ name, to }) => {
          const destination = policy.spaces.find(({ id }) => id === to)!;
          const { proper, article } = nameReading(destination);
          return {
            name,
            to: decodeOpaqueId(to, "SpaceId"),
            destination: destination.name,
            ...(proper && { destinationProper: proper }),
            ...(article !== undefined && { destinationArticle: article }),
          };
        });
      return { ...look, entities, exits };
    }
    function loadOf(
      state: WorldState,
      possessions: MobilityState["possessions"],
      book: Book,
      helping: Helping = NO_HELP,
    ) {
      const body = bodyOf(policy, VISITOR_BODY_KIND);
      return carriedLoad(
        { ...policy, facts: liveFacts(book) },
        state,
        body,
        visitorInventory(possessions, personaId),
        sharedOf(helping, guestId),
      );
    }
    /** How many times this visitor's place changed over the turns up to the one viewed. */
    function moves() {
      const last = viewing ?? (departed ? turns.indexOf(departed.turn) : turns.length - 1);
      let count = 0;
      let at: SpaceId | undefined;
      for (const turn of last < 0 ? turns : turns.slice(0, last + 1)) {
        const place = turn.places.get(guestId);
        if (place === undefined) continue;
        if (at !== undefined && place !== at) count += 1;
        at = place;
      }
      return count;
    }
    /** What a visitor in the light can read here of what others did. */
    function tracesAt(spaceId: string): NonNullable<GameAnswer["traces"]>[number][] {
      const { prints, forced } = word();
      const printed = prints.get(spaceId);
      const { senses } = current();
      return [
        ...forced
          .filter(({ place }) => place === spaceId)
          .map(({ way, entityId }) => ({
            kind: "forced" as const,
            // A thing as this visitor could tell it: one it never found is "something".
            text: `Someone forced ${entityId ? readingOf({ personaId, senses }, entityId, true) : (way ?? "something")}: it is broken, the marks fresh.`,
          })),
        ...(printed
          ? [
              {
                kind: "prints" as const,
                text: `Prints cross the soft ground here, of someone ${printed === "ordinary" ? "of ordinary height" : printed}.`,
              },
            ]
          : []),
      ];
    }
    /** The look from the visitor's place: on the game's rows while it plays live. */
    function sees(policy: ReturnType<typeof seenPolicy>, at: Seat): VisitorLook {
      const { spaceId, state, possessions, senses } = at;
      const visitor = { personaId, senses };
      if (!table.began || departed || viewing !== undefined)
        return lookAsVisitor(policy, spaceId, state, possessions, visitor);
      const { live, holders } = worldAt(table, at);
      return lookAsVisitorOnLiveWorld(policy, spaceId, live, holders, visitor);
    }
    /** The visitor's own pieces, and what the pack lets them tell of the others' holdings here. */
    function held(holdings: Holdings, spaceId: SpaceId): NonNullable<GameAnswer["holding"]> {
      const rules = holdingRules!;
      const pieces = (holdings.hands.get(guestId) ?? []).map((id) => {
        const { name, description } = rules.pieces.find((piece) => piece.id === id)!;
        return { id, name, ...(description !== undefined && { description }) };
      });
      if (rules.outside !== "count" || departed) return { pieces };
      const counted = others(spaceId).map((member) => ({
        ...personOf(member),
        count: holdings.hands.get(member.guestId)?.length ?? 0,
      }));
      return { pieces, others: counted.map(({ id, name, count }) => ({ id, name, count })) };
    }
    /** These turns' sound changes as this visitor heard them, in their own positions. */
    function heardIn(span: readonly Turn[]): SoundExplanation[] {
      const mine = span.flatMap(({ heard }) =>
        heard.filter((hearing) => hearing.guestId === guestId),
      );
      if (!mine.length) return [];
      const { at } = ownJournal(journal, guestId);
      return mine.map(({ change: { act, ...change } }) => {
        // Another visitor's action is not the hearer's to know: only what they heard.
        const cause = at(change.cause);
        return {
          ...change,
          cause: cause ?? at(change.position)!,
          ...(cause !== undefined && { act }),
          position: at(change.position)!,
        };
      });
    }
    /** What `heardSince` gives; `acted` when the answer is to the visitor's latest action. */
    function heardSince(acted: boolean) {
      if (!hasSounds) return [];
      const rounds = policy.game?.rounds;
      const own = turns.flatMap((turn, index) => (turn.actor === guestId ? [index] : []));
      const from = own.at(-(rounds?.orders.maximum ?? 1) - (acted ? 1 : 0)) ?? 0;
      return heardIn(turns.slice(from).filter((turn) => rounds || turn.actor !== guestId));
    }
    function read(
      refusal?: Refusal,
      found?: GameAnswer["found"],
      changes?: readonly SoundExplanation[],
      ruling?: RefereeAnswer,
      speech?: readonly PrivateGameSpeech[],
    ): GameAnswer {
      const {
        spaceId,
        state,
        possessions,
        outcome,
        earned,
        senses,
        knows,
        tired,
        helping,
        holdings,
        elements,
      } = current();
      const policy = seenPolicy(current());
      const score = earned.reduce((sum, point) => sum + values.get(point.id)!, 0) - table.charges;
      const rank = titles.find((title) => title.score <= score)?.title;
      // Only an action's own answer passes `changes`.
      const since = heardSince(changes !== undefined);
      const answer = {
        gameId,
        guestId,
        turn: turns.filter((turn) => turn.actor === guestId).length,
        moves: moves(),
        score,
        ...(points.length && { maximumScore }),
        ...(rank && { rank }),
        outcome,
        look: seenLook(policy, sees(policy, current()), spaceId, state, possessions, senses),
        light: placeLight(policy, spaceId, { state, senses }),
        inventory: carried(),
        people: [
          // A visitor who left sees the others as they stood then, never later arrivals.
          ...(departed?.people ?? others(spaceId).map(personOf)),
          ...characters
            .filter((character) => standsAt(character) === spaceId)
            .map(({ id }) => inhabitant(id)),
        ],
        ...(hasSounds
          ? (() => {
              const burning = new Set(burningSpaces(state, senses));
              return {
                sounds: audibleStandingSounds(policy, spaceId, burning, state),
                heard: heardStandingSounds(policy, spaceId, burning, state),
              };
            })()
          : {}),
        ...(found?.length ? { found } : {}),
        ...(changes?.length ? { changes } : {}),
        ...(since.length ? { heardSince: since } : {}),
        ...(refusal ? { refusal: { code: refusal.code, reason: refusal.reason } } : {}),
        ...(ruling && { ruling }),
        ...(speech?.length ? { speech } : {}),
        ...(lines(helping).length ? { together: lines(helping) } : {}),
        ...(policy.carrying && {
          load: loadAnswer(loadOf(state, possessions, current().book, helping)),
        }),
        ...(knowHow.length && { knowHow: knows.get(holderOf({ guestId })) ?? [] }),
        ...(tiredness && {
          tiredness: { level: tired.get(guestId) ?? 0, limit: tiredness.limit },
        }),
        ...(holdings && { holding: held(holdings, spaceId) }),
      };
      const { book } = current();
      const facts = policy.facts?.length
        ? answerFacts(
            { ...policy, facts: liveFacts(book) },
            { personaId, senses, spaceId, state },
            shownThings(answer),
            answer.people,
            (entity) => (elementsOf && elements ? toldElements(elementsOf, elements, entity) : []),
          )
        : [];
      const hurt = book.bodies.get(guestId);
      const fastened = fastenings.length || current().braces?.length ? fasteningView(answer) : [];
      const traces = answer.light === "dark" ? [] : tracesAt(spaceId);
      return clonePlain({
        ...answer,
        ...(facts.length ? { facts } : {}),
        ...(hurt && { hurt }),
        ...(fastened.length ? { fastenings: fastened } : {}),
        ...(traces.length ? { traces } : {}),
      });
    }
    // Keep the view at each journal position, including visits later undone or reset.
    const places = new Map<number, string>();
    // Every id this visitor's own answers showed and, only in a contested act's replay, every id in
    // their view after each turn another visitor took since they joined: the only ids a contested
    // act may name. Nothing here is recorded.
    const shown = new Set<string>();
    const collects = collecting === guestId;
    function show({ look, found, inventory }: GameAnswer, into: Set<string>) {
      if (look.ok) for (const { id } of look.entities) into.add(id);
      for (const { id } of [...(found ?? []), ...inventory]) into.add(id);
      return into;
    }
    function remember(position: number, answer: GameAnswer) {
      show(answer, shown);
      if (answer.look.ok) places.set(position, answer.look.name);
      return notice(answer);
    }
    // What the visitor has seen, from their own answers and from each turn another visitor makes.
    function notice(answer: GameAnswer) {
      if (seen.record(answer)) progress();
      if (answer.look.ok) {
        const { spaceId, state, senses } = current();
        rooms.record(answer.look, visitorDark(policy, spaceId, state, senses), {
          personaId,
          senses,
        });
      }
      return answer;
    }
    if (!table.quiet) remember(position, read());
    function blocked(): Refusal | undefined {
      if (current().outcome === "won")
        return {
          code: "won",
          reason: together()
            ? "The game is over: it was won."
            : "Undo or start over to play again.",
        };
      // The turns as they stood at the turn being viewed: a refusal's cause is decided at each.
      if ((viewing === undefined ? turns.length : viewing + 1) > SCENARIO_LIMITS.steps)
        return {
          code: "turn-limit",
          reason: together()
            ? "The game is over: it reached its turn limit."
            : "Undo or start over to continue.",
        };
      return undefined;
    }
    /**
     * The handle the world issues each thing here that the visitor's resolution reaches (in a world
     * with hidden things, or a light) when its public id does not resolve to exactly it (another
     * thing's name is that id, say), as hidden things get theirs; a name never stands in for an
     * id. `lost` holds each such thing no handle reaches (shut in a container, say).
     */
    function handlesOf(before: Seat) {
      const known = handles.get(before);
      if (known) return known;
      const policy = seenPolicy(before);
      const visitor = {
        personaId,
        senses: before.senses,
        spaceId: before.spaceId,
      };
      const lit = !visitorDark(policy, before.spaceId, before.state, before.senses);
      const here = new Set<string>(
        before.state.entities
          .filter((entity) => entity.spaceId === before.spaceId)
          .map((entity) => entity.objectId),
      );
      const issued = new Map<string, ObjectId>();
      for (const item of visitorItemsOf(policy, here)) {
        if ((lit && item.group) || !(protectedItems || item.light)) continue;
        const view = visitorItem(policy, visitor, item, lit);
        if (!view) continue;
        const resolved = resolveVisitorTarget(policy, before, visitor, view.id);
        if (resolved.ok && resolved.objectId === item.id) continue;
        issued.set(issuedVisitorHandle(policy, item), decodeOpaqueId(item.id, "ObjectId"));
      }
      const lost = new Set<string>();
      for (const [handle, id] of issued) {
        const resolved = resolveVisitorTarget(policy, before, { ...visitor, issued }, handle);
        if (resolved.ok && resolved.objectId === id) continue;
        issued.delete(handle);
        lost.add(id);
      }
      const result = { issued, lost };
      handles.set(before, result);
      return result;
    }
    function visitorOf(before: Seat) {
      return {
        personaId,
        senses: before.senses,
        spaceId: before.spaceId,
        roles: ["visitor"],
        presentPersonas: [],
        issued: handlesOf(before).issued,
        shared: sharedOf(before.helping ?? NO_HELP, guestId),
        steadying: steadying(before.helping ?? NO_HELP, { guestId }),
      };
    }
    const turnPlaces = () => turns[viewing ?? turns.length - 1]!.places;
    /** A person by their handle in people: another visitor here, or a character standing here. */
    function helperAt(handle: string, spaceId: SpaceId) {
      const character = characters.find(({ id }) => id === handle);
      if (character) {
        if (standsAt(character) !== spaceId) return unknownCharacter;
        return {
          ok: true,
          helper: { characterId: character.id } as Helper,
          person: inhabitant(character.id),
          character,
        } as const;
      }
      const other = addressee(handle, spaceId);
      if (!other.ok) return other;
      return {
        ok: true,
        helper: { guestId: other.member.guestId } as Helper,
        person: other.person,
        character: undefined,
      } as const;
    }
    function personFor(helper: Helper) {
      if ("characterId" in helper) return inhabitant(helper.characterId);
      const member = members.find((member) => member.guestId === helper.guestId);
      return member ? personOf(member) : self;
    }
    function bodyFor(helper: Helper, state: WorldState) {
      if ("guestId" in helper) return bodyOf(policy, VISITOR_BODY_KIND);
      const entity = state.entities.find(({ objectId }) => objectId === helper.characterId);
      return bodyOf(policy, entity ? bodyKind(entity) : VISITOR_BODY_KIND);
    }
    function heldBy(helper: Helper, possessions: MobilityState["possessions"]) {
      return possessions
        .filter(({ holder }) =>
          "guestId" in helper
            ? holder.kind === "persona" && holder.personaId === helper.guestId
            : holder.kind === "character" && holder.objectId === helper.characterId,
        )
        .map(({ objectId }) => objectId);
    }
    const exitAt = (spaceId: string, name: string) =>
      policy.spaces.find(({ id }) => id === spaceId)?.exits.find((exit) => exit.name === name);
    /** Whether someone who stays behind, none of `crossing`, steadies `exit` at `spaceId`. */
    const steadiedAt = (
      helping: Helping,
      spaceId: string,
      exit: string,
      crossing: readonly string[],
    ) =>
      helping.steadies.some(
        (steady) =>
          steady.spaceId === spaceId &&
          steady.exit === exit &&
          !crossing.some((guest) => isGuest(steady.by, guest)),
      );
    /** The words of an ask after "asks you": "to help lift the chest", "for a leg up north". */
    function askWords(
      help: AskKind,
      objectId: string | undefined,
      exit: string | undefined,
      named: (id: string) => string,
    ) {
      switch (help) {
        case "lift":
          return `to help lift ${named(objectId!)}`;
        case "hold":
          return `to hold ${named(objectId!)}`;
        case "leg-up":
          return `for a leg up ${exit}`;
        case "steady":
          return `to steady the way ${exit}`;
        case "give":
          return `to take ${named(objectId!)} as a gift`;
      }
    }
    /** A thing borne with another or held for one changes hands only once they let go. */
    const sharedGift = {
      ok: false,
      code: "busy",
      reason:
        "That is borne with another or held for one. It cannot change hands until they let go.",
    } as const;
    /**
     * `said`, with the rules' `reason` after it only when this visitor has found `objectId`: the
     * rules name the thing, and one they never found stays unnamed.
     */
    function unseen(said: string, objectId: string | undefined, reason: string) {
      return objectId === undefined || found(objectId) ? `${said} ${reason}` : said;
    }
    /** Whether this visitor knows `objectId` now: one they never found a refusal never names. */
    function found(objectId: string) {
      return known(objectId).id !== undefined;
    }
    /** The rules a carrying world weighs by: things as `book` has them now, broken or mended. */
    function carrierOf(book: Book) {
      return policy.carrying ? { ...policy, facts: liveFacts(book) } : policy;
    }
    function crossing(
      now: MobilityState,
      mover: Parameters<typeof decideVisitorMobility>[2],
      to: SpaceId,
      exit: string,
      book: Book,
    ) {
      const space = policy.spaceDefinitions.find((space) => space.id === to);
      if (!space) throw new Error("Missing destination frame");
      return decideVisitorMobility(carrierOf(book), now, mover, {
        kind: "crossSpace",
        spaceId: to,
        frameId: decodeOpaqueId(space.frame.frameId, "SpatialFrameId"),
        exit,
      });
    }
    interface Standing extends MobilityState {
      readonly senses: VisitorSenses;
      readonly helping: Helping;
      readonly spaceId: SpaceId;
      readonly book: Book;
    }
    /**
     * The visitor `giver` hands `objectId` to the visitor `to`, both at `at.spaceId`, by the pack's
     * `give` rule and what the other's body can bear, counting what they bear with another and the
     * hands they keep on ways they steady: the world after it, or why not.
     */
    function handOver(giver: string, to: string, objectId: ObjectId, at: Standing) {
      const personaId = decodeOpaqueId(to, "WorldPersonaId");
      return decideVisitorMobility(
        carrierOf(at.book),
        at,
        {
          personaId: decodeOpaqueId(giver, "WorldPersonaId"),
          senses: at.senses,
          spaceId: at.spaceId,
          roles: ["visitor"],
          presentPersonas: [personaId],
          shared: sharedOf(at.helping, giver),
          steadying: steadying(at.helping, { guestId: giver }),
        },
        {
          kind: "give",
          objectId,
          recipient: { kind: "persona", personaId },
          recipientShared: sharedOf(at.helping, to),
          recipientSteadying: steadying(at.helping, { guestId: to }),
        },
      );
    }
    /**
     * `helper` gives `help` to the visitor `asker`, both at `at.spaceId`: the world after it, or why
     * not. A lift takes the thing up between them, a hold moves it into the helper's hands, a
     * steadied way stays steady while the helper stays, and a leg up takes the asker through the
     * high way (`moved`).
     */
    function assist(
      help: HelpKind,
      asker: string,
      helper: Helper,
      operand: { readonly objectId?: ObjectId; readonly exit?: string },
      at: Standing,
    ) {
      const fail = (code: string, reason: string) => ({ ok: false, code, reason }) as const;
      if (
        help === "lift" &&
        policy.carrying &&
        operand.objectId &&
        factOf(operand.objectId, "propulsion")?.value
      )
        return fail("too-much", "Use the carrier’s travel action instead.");
      const name = capitalized(nameOf(personFor(helper)));
      const shared = sharedOf(at.helping, asker);
      const theirs =
        "guestId" in helper
          ? sharedOf(at.helping, helper.guestId)
          : at.helping.lifts
              .filter(
                ({ partner }) =>
                  "characterId" in partner && partner.characterId === helper.characterId,
              )
              .map(({ objectId }) => objectId);
      if (help === "lift" && shared.length)
        return fail("busy", "You already carry something with someone. You could let go first.");
      if (help === "lift" && theirs.length)
        return fail("busy", `${name} already carries something with someone.`);
      const denial = helperDenial(
        carrierOf(at.book),
        at.state,
        bodyFor(helper, at.state),
        heldBy(helper, at.possessions),
        help,
        operand.objectId,
        theirs,
        steadying(at.helping, helper),
      );
      if (denial) return fail("cannot-help", `${name} ${denial}.`);
      const mover = {
        personaId: decodeOpaqueId(asker, "WorldPersonaId"),
        senses: at.senses,
        spaceId: at.spaceId,
        roles: ["visitor"],
        presentPersonas: [],
        shared,
        steadying: steadying(at.helping, { guestId: asker }),
      };
      const { state, possessions, senses, helping } = at;
      switch (help) {
        case "lift": {
          const objectId = operand.objectId!;
          const containerId = state.entities.find((entity) => entity.objectId === objectId)
            ?.containment?.containerId;
          const lifted = decideVisitorMobility(
            carrierOf(at.book),
            at,
            { ...mover, shared: [...shared, objectId] },
            containerId
              ? { kind: "removeFromContainer", objectId, containerId }
              : { kind: "pickup", objectId },
          );
          if (!lifted.ok) return lifted;
          return {
            ok: true,
            state: lifted.state,
            possessions: lifted.possessions,
            senses,
            helping: {
              ...helping,
              lifts: [...helping.lifts, { objectId, holder: asker, partner: helper }],
            },
          } as const;
        }
        case "hold": {
          const objectId = operand.objectId!;
          if (shared.includes(objectId))
            return fail("busy", "You carry that with someone. You could let go first.");
          // A thing held for another changes hands again only once that hold ends.
          if (inHelp(helping, objectId)) return sharedGift;
          if (!visitorInventory(possessions, mover.personaId).includes(objectId))
            return fail("not-held", "You are not carrying that object.");
          const holder =
            "guestId" in helper
              ? {
                  kind: "persona" as const,
                  personaId: decodeOpaqueId(helper.guestId, "WorldPersonaId"),
                }
              : {
                  kind: "character" as const,
                  objectId: decodeOpaqueId(helper.characterId, "ObjectId"),
                };
          // The thing changes hands as a gift would: the pack's mobility rules decide it.
          const given = decideVisitorMobility(
            carrierOf(at.book),
            at,
            { ...mover, presentPersonas: holder.kind === "persona" ? [holder.personaId] : [] },
            {
              kind: "give",
              objectId,
              recipient: holder,
              recipientShared: theirs,
              recipientSteadying: steadying(at.helping, helper),
              hold: true,
            },
          );
          if (!given.ok) return given;
          return {
            ok: true,
            state: given.state,
            possessions: given.possessions,
            senses,
            helping: {
              ...helping,
              holds: [...helping.holds, { objectId, by: helper, for: asker }],
            },
          } as const;
        }
        case "leg-up":
        case "steady": {
          const exit = exitAt(at.spaceId, operand.exit!);
          if (!exit) return fail("no-exit", "There is no such exit here.");
          if (help === "steady") {
            if (!exit.way?.steady)
              return fail("no-need", `The way ${exit.name} holds still without help.`);
            const steady = { spaceId: at.spaceId, exit: exit.name, by: helper, for: asker };
            return {
              ok: true,
              state,
              possessions,
              senses,
              helping: { ...helping, steadies: [...helping.steadies, steady] },
            } as const;
          }
          if (!exit.way?.high)
            return fail("no-need", `You can reach the way ${exit.name} without a leg up.`);
          if (shared.length)
            return fail(
              "busy",
              "You cannot climb while you carry something with someone. You could let go first.",
            );
          const route = decideVisitorAction(
            carrierOf(at.book),
            at.spaceId,
            { kind: "move", exit: exit.name },
            { ...mover, state },
          );
          if (!route.ok) return route;
          const unsteady = wayHelpDenial(exit, {
            legUp: true,
            steadied: steadiedAt(helping, at.spaceId, exit.name, [asker]),
          });
          if (unsteady) return fail(unsteady.code, unsteady.reason);
          let after: MobilityState = at;
          if (visitorInventory(possessions, mover.personaId).length) {
            const crossed = crossing(at, mover, route.spaceId, exit.name, at.book);
            if (!crossed.ok) return crossed;
            after = crossed;
          }
          return {
            ok: true,
            state: after.state,
            possessions: after.possessions,
            senses:
              route.transition?.kind === "moved"
                ? replayVisitorSense(senses, { ...route.transition, personaId: mover.personaId })
                : senses,
            helping,
            moved: route.spaceId,
          } as const;
        }
      }
    }
    /**
     * A thing as this visitor knows it: their handle for it and its name in a sentence; one they
     * never found has no handle and is "something", as the feed reads it.
     */
    function known(id: string): { readonly id?: string; readonly name: string } {
      const item = entityOf(id);
      if (!item) return { name: "something" };
      if (!item.discoverBy && !item.group) return { id, name: reading(item) };
      const { spaceId, state, senses } = current();
      const lit = !visitorDark(policy, spaceId, state, senses);
      const view = visitorItem(policy, { personaId, senses }, item, lit);
      return view ? { id: view.id, name: called(view) } : { name: "something" };
    }
    /** This visitor's asks and help, as their answer tells them. */
    function lines(helping: Helping = NO_HELP): PrivateGameTogether[] {
      const told: PrivateGameTogether[] = [];
      const line = (
        kind: PrivateGameTogether["kind"],
        helper: Helper,
        help: AskKind,
        text: (name: string) => string,
        about: { readonly objectId?: string; readonly exit?: string } = {},
        unfound?: string,
      ) => {
        const person = personFor(helper);
        const handle =
          about.objectId === undefined ? undefined : (known(about.objectId).id ?? unfound);
        told.push({
          kind,
          person,
          help,
          ...(handle !== undefined && { objectId: handle }),
          ...(about.exit !== undefined && { exit: about.exit }),
          text: text(nameOf(person)),
        });
      };
      for (const ask of helping.asks) {
        const words = askWords(ask.help, ask.objectId, ask.exit, (id) => known(id).name);
        if (ask.to === guestId)
          // A thing they never found is named by the ask's own handle, so a yes is to this ask.
          line(
            "asked",
            { guestId: ask.by },
            ask.help,
            (name) => `${name} asks you ${words}.`,
            ask,
            askHandle(ask),
          );
        else if (ask.by === guestId)
          line(
            "asking",
            { guestId: ask.to },
            ask.help,
            (name) => `You asked ${name} ${words}.`,
            ask,
          );
      }
      for (const lift of helping.lifts) {
        const other =
          lift.holder === guestId
            ? lift.partner
            : isGuest(lift.partner, guestId)
              ? { guestId: lift.holder }
              : undefined;
        if (other)
          line(
            "with",
            other,
            "lift",
            (name) => `You carry ${known(lift.objectId).name} with ${name}.`,
          );
      }
      for (const hold of helping.holds) {
        const thing = known(hold.objectId).name;
        if (isGuest(hold.by, guestId))
          line("with", { guestId: hold.for }, "hold", (name) => `You hold ${thing} for ${name}.`);
        else if (hold.for === guestId)
          line("with", hold.by, "hold", (name) => `${capitalized(name)} holds ${thing} for you.`);
      }
      for (const steady of helping.steadies) {
        if (isGuest(steady.by, guestId))
          line(
            "with",
            { guestId: steady.for },
            "steady",
            (name) => `You steady the way ${steady.exit} for ${name}.`,
          );
        else if (steady.for === guestId)
          line(
            "with",
            steady.by,
            "steady",
            (name) => `${capitalized(name)} steadies the way ${steady.exit} for you.`,
          );
      }
      return told;
    }
    function resolverOf(before: Seat) {
      const visitor = visitorOf(before);
      const policy = seenPolicy(before);
      return (objectId: ObjectId) => {
        if (protectedItems) return resolveVisitorTarget(policy, before, visitor, objectId);
        const issued = visitor.issued.get(objectId);
        return { ok: true as const, objectId: issued ?? objectId };
      };
    }
    /** Whether this visitor carries `id`. */
    function carries(before: Seat, id: string) {
      return before.possessions.some(
        ({ objectId, holder }) =>
          objectId === id && holder.kind === "persona" && holder.personaId === personaId,
      );
    }
    /** A thing's name as a refusal says it. */
    const thingNameOf = (id: string) => called(entityOf(id) ?? { name: "it", article: "" });
    /**
     * The exit `exit` here as the visitor can find it, by the same rule a move takes: in the
     * light, or lit, or a passage remembered; `dark` when it is too dark to find, else undefined.
     */
    function exitHere(before: Seat, exit: string) {
      const room = policy.spaces.find(({ id }) => id === before.spaceId);
      const way = room?.exits.find(({ name }) => name === exit);
      // The dark comes first, as in a move: a guess in the dark tells no real way from a made-up one.
      if (!visitorDark(seenPolicy(before), before.spaceId, before.state, before.senses)) return way;
      const found =
        room &&
        way &&
        (way.lit || remembersVisitorExit(policy, { personaId, senses: before.senses }, room, way));
      return found ? way : ("dark" as const);
    }
    const tooDark = {
      ok: false,
      code: "too-dark",
      reason: "It is too dark to find that way.",
    } as const;
    /**
     * Whether `id` lies here, loose or in a container, with neither it nor any container around
     * it in anyone's hands: this visitor's, another's or a character's.
     */
    function liesHere(before: Seat, id: string) {
      const chain = new Set([id, ...enclosing(before, id)]);
      return (
        !before.possessions.some(({ objectId }) => chain.has(objectId)) &&
        before.state.entities.find(({ objectId }) => objectId === id)?.spaceId === before.spaceId
      );
    }
    /** Whether `id` is in this visitor's place, carried or not: the only things a hold is told of. */
    function within(before: Seat, id: string) {
      return (
        before.state.entities.find(({ objectId }) => objectId === id)?.spaceId === before.spaceId
      );
    }
    /** The containers around `objectId`, innermost first. */
    function enclosing(before: Seat, objectId: string) {
      const around: string[] = [];
      const parent = (id: string) =>
        before.state.entities.find((entity) => entity.objectId === id)?.containment?.containerId;
      for (let at = parent(objectId); at && !around.includes(at); at = parent(at)) around.push(at);
      return around;
    }
    /** The first of `containers` a fastened lid keeps shut, as a `Hold`. */
    function shutLid(before: Seat, containers: readonly string[]) {
      for (const id of containers) {
        const lid = thingHold(before, id, thingNameOf(id));
        if (lid && lid.fastening?.to === undefined && holds(lid)) return lid;
      }
      return undefined;
    }
    /**
     * A fastened chain, nail or lock with one end in what moving `objectId` takes along (itself
     * and all it contains) and the other end outside it, as a `Hold` on the thing held.
     */
    function tieAcross(before: Seat, objectId: string) {
      const moving = new Set([objectId]);
      for (const id of moving)
        for (const entity of before.state.entities)
          if (entity.containment?.containerId === id) moving.add(entity.objectId);
      for (const fastening of fastenings) {
        if (fastening.to === undefined || !("entityId" in fastening.on)) continue;
        if (moving.has(fastening.on.entityId) === moving.has(fastening.to)) continue;
        if (conditionOf(before, fastening) !== "fastened") continue;
        return thingHold(before, fastening.on.entityId, thingNameOf(fastening.on.entityId));
      }
      return undefined;
    }
    /**
     * What keeps help from moving what it would, told only of what is here: a lift takes a thing
     * up, as a pickup does, a hold hands it over, as a gift does, and a leg up goes through a way,
     * as a move does.
     */
    function heldFast(
      before: Seat,
      help: HelpKind,
      operand: { readonly objectId?: string; readonly exit?: string },
    ): Hold | undefined {
      const { objectId, exit } = operand;
      if (help === "leg-up" && exit !== undefined) {
        const door = doorAt(before, exit);
        return door && holds(door) ? door : undefined;
      }
      if (objectId === undefined || !within(before, objectId)) return undefined;
      if (help === "lift")
        return tieAcross(before, objectId) ?? shutLid(before, enclosing(before, objectId));
      return help === "hold" ? tieAcross(before, objectId) : undefined;
    }
    /**
     * What holds the exit `exit` here: its fastening and condition, the things set against it on
     * this side and on the far side, or undefined for no such exit.
     */
    function doorAt(before: Seat, exit: string) {
      const door = doorHold(
        fastenings,
        policy.spaces,
        { spaceId: before.spaceId, latches: before.latches, braces: activeBraces(before) },
        exit,
      );
      return door && { ...door, subject: `the way ${exit}`, target: exit };
    }
    type Hold = FasteningHold & {
      readonly subject: string;
      readonly target: string;
      readonly to?: string;
    };
    /** What a thing's own fastening, or its container's, holds it by, as a `Hold`. */
    function thingHold(before: Seat, objectId: string, subject: string): Hold | undefined {
      const hold = thingFasteningHold(fastenings, before, objectId);
      if (!hold) return undefined;
      const to = hold.fastening.to && entityOf(hold.fastening.to);
      return {
        subject,
        target: objectId,
        ...hold,
        ...(to && { to: called(to) }),
      };
    }
    /** Why a hold will not give, in words, with a way past the visitor could sense. */
    function holdRefusal(before: Seat, hold: Hold, word?: string) {
      const facts = liveFacts(before.book);
      const lit = !visitorDark(seenPolicy(before), before.spaceId, before.state, before.senses);
      const keyId = hold.fastening?.keyId;
      const key = keyId !== undefined && carries(before, keyId) ? entityOf(keyId) : undefined;
      return {
        ok: false,
        code: "fastened",
        reason: refusalWords({
          ...(hold.fastening && { fastening: hold.fastening }),
          fastened: hold.condition === "fastened",
          subject: hold.subject,
          ...(hold.to !== undefined && { to: hold.to }),
          braces: [
            ...hold.own.map((brace) => ({ name: called(entityOf(brace.objectId)!) })),
            ...hold.far.map(() => ({})),
          ],
          attempt: {
            carries: (id) => carries(before, id),
            inside: hold.inside,
            ...(word !== undefined && { word }),
          },
          ...(key && { keyName: yours(key) }),
          sensing: sensing(policy.facts, lit),
          push: push(facts, false),
          holds: holding(hold, facts),
        }),
      } as const;
    }
    /**
     * The hold an `unfasten`, `fasten` or `force` names: an exit here the visitor can find, or a
     * thing in reach here.
     */
    function holdOf(before: Seat, target: string) {
      const way = exitHere(before, target);
      if (way && way !== "dark")
        return { ok: true, hold: doorAt(before, target)! as Hold } as const;
      // In the dark, a name that is neither a way found nor a thing in reach is too dark to find.
      const thing = resolverOf(before)(target as ObjectId);
      if (!thing.ok) return way === "dark" ? tooDark : thing;
      // A pack without discovery passes raw ids: only a thing in view here, or carried, is reached.
      const here = visitorInView(seenPolicy(before), before, { personaId }, before.spaceId);
      if (!here?.has(thing.objectId))
        return way === "dark"
          ? tooDark
          : ({ ok: false, code: "unavailable", reason: "That is not within reach." } as const);
      const entity = entityOf(thing.objectId);
      const hold = entity && thingHold(before, thing.objectId, called(entity));
      if (!hold)
        return { ok: false, code: "not-fastened", reason: "Nothing fastens that." } as const;
      return { ok: true, hold } as const;
    }
    /** The first know-how a use of a thing takes that the holder lacks: it takes every kind that opens it. */
    function lacking(before: Seat, holder: string, use: string, targetId: ObjectId) {
      return knowHow.find(
        ({ id, opens }) =>
          opens.some((open) => open.use === use && open.targetId === targetId) &&
          !(before.knows.get(holder)?.some((known) => known.id === id) ?? false),
      );
    }
    const lacks = (rule: { readonly name: string }) => ({
      code: "know-how",
      reason: `That takes know-how you lack: ${rule.name}.`,
    });
    function refereeMenu(input: RefereeInput) {
      const { action, toolId, targetId } = input;
      checkRefereeText(action);
      const refused = (refusal: Refusal) => ({ ok: false, refusal }) as const;
      const stop = blocked();
      if (stop) return refused(stop);
      const before = current();
      const visitor = visitorOf(before);
      const resolve = resolverOf(before);
      type Pair = { toolId: ObjectId; targetId: ObjectId };
      type Offer = RefereeMenu["offers"][number];
      const offers: Offer[] = [];
      const pairs = new Map<Offer, Pair>();
      function marks(
        pair: Pair,
        choices: Extract<ReturnType<typeof visitorRefereeChoices>, { ok: true }>,
        details?: {
          toolId: string;
          targetId: string;
          tool: string;
          target: string;
        },
      ) {
        // Private games have no confirmation step for irreversible strikes.
        const rule = entityOf(pair.targetId);
        if (rule?.irreversible || rule?.irreversibleUses?.includes("strike")) return;
        // A mark is a strike, so it takes the know-how a strike on the target takes.
        if (lacking(before, holderOf({ guestId }), "strike", pair.targetId)) return;
        for (const choice of choices.offers) {
          if (choice.kind !== "mark") continue;
          const offer = { ...choice, ...details };
          offers.push(offer);
          pairs.set(offer, pair);
        }
      }
      const describe = (item: { name: string; description: string }) =>
        `${item.name}: ${item.description}`;
      let menu;
      let descriptions;
      if (toolId !== undefined && targetId !== undefined) {
        const tool = resolve(toolId);
        const target = resolve(targetId);
        if (!target.ok && target.code === "group") return refused(target);
        if (!tool.ok) return refused(tool);
        if (!target.ok) return refused(target);
        const pair = { toolId: tool.objectId, targetId: target.objectId };
        const choices = visitorRefereeChoices(policy, before, visitor, pair);
        if (!choices.ok) return refused(choices);
        const unknown = lacking(before, holderOf({ guestId }), "strike", pair.targetId);
        if (unknown) return refused(lacks(unknown));
        menu = choices;
        marks(pair, choices);
        descriptions = {
          tool: describe(entityOf(pair.toolId)!),
          target: describe(entityOf(pair.targetId)!),
        };
      } else {
        menu = visitorRefereeDiscoveryChoices(policy, before, visitor);
        const { look, inventory, light } = read();
        const views = new Map<ObjectId, GameAnswer["inventory"][number]>();
        for (const item of [...(look.ok ? look.entities : []), ...inventory])
          views.set(item.id, item);
        for (const discovery of visitor.senses.discoveries) {
          if (discovery.personaId !== personaId) continue;
          const rule = entityOf(discovery.objectId);
          if (!rule) continue;
          const view = visitorItem(policy, visitor, rule, light !== "dark");
          if (view && !views.has(view.id)) views.set(view.id, view);
        }
        const things = [...views.values()].flatMap((item) => {
          const resolved = resolve(item.id);
          if (!resolved.ok) return [];
          const rule = entityOf(resolved.objectId);
          return [{ item, id: resolved.objectId, rule }];
        });
        for (const tool of things) {
          if (!tool.rule?.toolUses?.includes("strike")) continue;
          if (toolId !== undefined && tool.item.id !== toolId) continue;
          for (const target of things) {
            if (!target.rule?.targetUses?.includes("strike")) continue;
            if (targetId !== undefined && target.item.id !== targetId) continue;
            const pair = { toolId: tool.id, targetId: target.id };
            const choices = visitorRefereeChoices(policy, before, visitor, pair);
            if (choices.ok)
              marks(pair, choices, {
                toolId: tool.item.id,
                targetId: target.item.id,
                tool: describe(tool.item),
                target: describe(target.item),
              });
          }
        }
      }
      for (const offer of menu.offers) if (offer.kind === "found") offers.push(offer);
      const { scene: view, acts } = refereeActs();
      // Words alone may mean any act here; a named tool or target asks only about marks.
      if (toolId === undefined && targetId === undefined) offers.push(...actOffers(view, acts));
      if (!offers.length) return refused({ code: "no-effect", reason: noEffect });
      const request: RefereeMenu = {
        action,
        ...descriptions,
        conditions: menu.conditions,
        scene: view,
        offers,
      };
      return { ok: true, request, pairs } as const;
    }
    /** Every act the player could name here before the rules decide, and what they perceive. */
    function refereeActs(): { scene: RefereeScene; acts: GameAction[] } {
      const before = current();
      const resolve = resolverOf(before);
      const { state, visitor, issued } = sceneView(before);
      const answer = read();
      const exits = answer.look.ok
        ? new Set(answer.look.exits.map(({ name }) => name))
        : rooms.exits(before.spaceId);
      const { actions, things } = actionScene(
        answer,
        exits,
        seen.names,
        policy,
        state,
        visitor,
        issued,
        protectedItems,
        () => ({ ok: true }),
      );
      const people = answer.people.map(({ id, name }) => ({ id, name }));
      // Private games have no confirmation step: an irreversible use, or one that would break
      // its target, is never offered, as no irreversible strike is offered as a mark.
      const confirmed = (act: GameAction) => {
        if (act.kind === "hit") {
          const blow = decide(act);
          return blow.ok
            ? blow.changed.some(({ step }) => step === "broken")
            : blow.code === "would-fall";
        }
        if (act.kind !== "use") return false;
        const tool = resolve(act.toolId);
        const target = resolve(act.targetId);
        if (!tool.ok || !target.ok) return false;
        const rule = entityOf(target.objectId);
        if (rule?.irreversible || rule?.irreversibleUses?.includes(act.use)) return true;
        const result = decideVisitorUse(policy, before, visitorOf(before), {
          ...act,
          toolId: tool.objectId,
          targetId: target.objectId,
        });
        const broken = (entities: WorldState["entities"]) =>
          entities.find(({ objectId }) => objectId === target.objectId)?.useCondition?.broken;
        return result.ok && !broken(before.state.entities) && !!broken(result.state.entities);
      };
      const further = furtherActs(answer, [...exits], things);
      const acts = [...actions, ...further.acts].filter((act) => !confirmed(act));
      acts.push({ kind: "wait" });
      for (const person of answer.people) {
        if (person.kind === "inhabitant") {
          for (const kind of ["talk", "hush", "shove"] as const)
            acts.push({ kind, characterId: person.id });
          continue;
        }
        // Gifts go to another visitor; a character takes none in an ordinary game.
        for (const { id, carried } of things)
          if (carried)
            acts.push({
              kind: "give",
              objectId: decodeOpaqueId(id, "ObjectId"),
              characterId: person.id,
            });
      }
      // At the entry, a thing another visitor holds, or one who left last carried, can be called
      // back by its name; one this visitor never found is not on the list.
      if (together() && before.spaceId === firstPlace) {
        const away = [
          ...before.possessions.map(({ objectId }) => objectId),
          ...(before.carried?.keys() ?? []),
        ];
        for (const objectId of new Set(away)) {
          const item = entityOf(objectId);
          if (!item) continue;
          const act = { kind: "recall", objectId: decodeOpaqueId(item.name, "ObjectId") } as const;
          const called = decide(act);
          if (called.ok || called.code !== "not-held") acts.push(act);
        }
      }
      const { look } = answer;
      return {
        scene: {
          ...(look.ok && { place: { name: look.name, description: look.description } }),
          things: things.map(({ id, name, description, carried }) => ({
            id,
            name,
            description,
            carried,
          })),
          people,
          exits: waysOut(answer, exits).map(({ name, description }) => ({
            name,
            description: [
              description,
              ...(answer.fastenings ?? []).flatMap(({ target, words }) =>
                target === name ? [words] : [],
              ),
            ].join(" "),
          })),
          ...(further.others.length && { others: further.others }),
        },
        acts,
      };
    }
    /** Each exit here by the name `move` takes, and where it leads if the visitor can tell. */
    function waysOut(answer: GameAnswer, exits: ReadonlySet<string>) {
      const { spaceId } = current();
      const { look, light } = answer;
      return [...exits].map((name) => {
        // In the dark, only a place the visitor has been is named.
        const seen =
          light !== "dark" && look.ok
            ? look.exits.find((exit) => exit.name === name)?.destination
            : undefined;
        const to = seen ?? rooms.leadsTo(spaceId, name);
        return {
          id: name,
          name,
          description: to === undefined ? "You have not been this way yet." : `It leads to ${to}.`,
        };
      });
    }
    /**
     * The acts the scene's own list leaves out, each by the handles it takes: fastenings, blows and
     * mending, claims, elements, help, know-how, holdings and rest, each kind only where this game
     * has what it acts on. Words an act carries (a spoken password, a topic) are the player's own to
     * send, so none is offered with them.
     */
    function furtherActs(
      answer: GameAnswer,
      exits: readonly string[],
      things: readonly { readonly id: string; readonly carried: boolean }[],
    ) {
      const before = current();
      const { book } = before;
      const resolve = resolverOf(before);
      const acts: GameAction[] = [];
      const others: { id: string; name: string }[] = [];
      const items = things.flatMap(({ id, carried }) => {
        const objectId = decodeOpaqueId(id, "ObjectId");
        const target = resolve(objectId);
        return target.ok
          ? [{ objectId, id: target.objectId, carried, matter: matterOf(book, target.objectId) }]
          : [];
      });
      const held = items.filter(({ carried }) => carried);
      const visitors = answer.people.filter(({ kind }) => kind !== "inhabitant");
      const inhabitants = answer.people.filter(({ kind }) => kind === "inhabitant");
      // The dark shows no fastening, yet one on a remembered way or a thing found by touch still
      // opens by name: there every one is offered, so the list tells nothing of which is fastened.
      const unseen =
        answer.light === "dark" && fastenings.length
          ? [...exits, ...items.map(({ objectId }) => objectId)]
          : [];
      const fastened = new Set<string>([
        ...(answer.fastenings ?? []).map(({ target }) => target),
        ...unseen,
      ]);
      for (const target of fastened)
        acts.push({ kind: "unfasten", target }, { kind: "fasten", target });
      // Something set against a way's far side is not seen from here, so every way can be forced.
      for (const target of new Set([...fastened, ...exits])) {
        acts.push({ kind: "force", target });
        for (const { objectId, id } of held)
          if (entityOf(id)?.toolUses?.includes("pry"))
            acts.push({ kind: "force", target, toolId: objectId });
      }
      for (const { objectId } of held)
        for (const exit of exits) acts.push({ kind: "brace", objectId, exit });
      for (const tool of held) {
        if (!tool.matter) continue;
        for (const target of items)
          if (target.matter && target.id !== tool.id)
            acts.push({ kind: "hit", toolId: tool.objectId, targetId: target.objectId });
        if (policy.game?.harm)
          for (const { id } of visitors)
            acts.push({ kind: "hit", toolId: tool.objectId, targetId: id });
      }
      for (const target of items) {
        if (!target.matter || liveOf(book, target.id, target.matter).step === "whole") continue;
        for (const material of items)
          for (const tool of held)
            if (
              material.matter &&
              tool.matter &&
              new Set([target.id, material.id, tool.id]).size === 3
            )
              acts.push({
                kind: "mend",
                targetId: target.objectId,
                materialId: material.objectId,
                toolId: tool.objectId,
              });
      }
      for (const board of items) {
        const size = factOf(board.id, "size")?.value;
        if (
          !board.matter ||
          !canBar({ ...board.matter, ...(typeof size === "string" && { size }) })
        )
          continue;
        for (const target of items)
          if (target.id !== board.id && opensUp(before.state, target.id))
            acts.push({ kind: "bar", objectId: board.objectId, targetId: target.objectId });
      }
      // A thing in reach can be claimed before anyone joins, and one already claimed says whose it is.
      for (const { objectId, id } of items)
        if (book.claims.get(id) !== guestId) acts.push({ kind: "claim", objectId });
      // Leave to damage a claimed thing is given from anywhere, to any other visitor of the game,
      // by whatever handle the named act would resolve there.
      const company = members.filter((member) => member.guestId !== guestId).map(personOf);
      const { visitor, issued } = sceneView(before);
      for (const [claimed, claimer] of company.length ? book.claims : []) {
        const item = entityOf(claimed);
        if (claimer !== guestId || !item) continue;
        const shown = items.find(({ id }) => id === claimed)?.objectId;
        const view = visitorItem(policy, visitor, item, answer.light !== "dark");
        const handle = shown ?? issued(claimed) ?? view?.id ?? item.id;
        const objectId = decodeOpaqueId(handle, "ObjectId");
        const named = resolve(objectId);
        if (!named.ok || named.objectId !== claimed) continue;
        if (!shown) others.push({ id: objectId, name: item.name });
        for (const { id: personId, name } of company) {
          acts.push({ kind: "allow", objectId, personId });
          others.push({ id: personId, name });
        }
      }
      const fallen = before.state.entities.flatMap(({ objectId }) =>
        book.fallen.has(objectId) ? [objectId as string] : [],
      );
      if (journal[0]?.kind === "started" && journal[0].guestId === guestId)
        for (const id of new Set([...book.wrecks.keys(), ...fallen])) {
          acts.push({ kind: "restore", objectId: id });
          others.push({ id, name: entityOf(id)?.name ?? id });
        }
      if (elementsOf)
        for (const { objectId } of held) {
          acts.push({ kind: "pour", objectId }, ...elementActs(objectId, items));
        }
      for (const { id: personId } of answer.people) {
        for (const { objectId, carried } of items)
          acts.push({ kind: carried ? "hold" : "lift", objectId, personId });
        for (const exit of exits)
          acts.push({ kind: "leg-up", exit, personId }, { kind: "steady", exit, personId });
      }
      for (const { kind, person, help, objectId, exit } of answer.together ?? [])
        if (kind === "asked")
          acts.push(
            {
              kind: "accept",
              personId: person.id,
              help,
              ...(objectId !== undefined && { objectId: decodeOpaqueId(objectId, "ObjectId") }),
              ...(exit !== undefined && { exit }),
            },
            { kind: "decline", personId: person.id },
          );
      if (answer.together?.some(({ kind }) => kind !== "asked")) acts.push({ kind: "let-go" });
      for (const { id, name } of answer.knowHow ?? []) {
        for (const { id: to } of answer.people) acts.push({ kind: "teach", knowHow: id, to });
        others.push({ id, name });
      }
      for (const { id: from } of inhabitants)
        for (const { id, name } of before.knows.get(holderOf({ characterId: from })) ?? []) {
          acts.push({ kind: "learn", knowHow: id, from });
          others.push({ id, name });
        }
      if (knowHow.some(({ readIn }) => readIn?.length))
        for (const { objectId } of items) acts.push({ kind: "read", objectId });
      if (tiredness) acts.push({ kind: "rest" });
      acts.push(...mediaActs(things));
      for (const { id: pieceId, name } of answer.holding?.pieces ?? []) {
        acts.push({ kind: "play", pieceId });
        for (const { id: personId } of visitors)
          acts.push({ kind: "show", pieceId, personId }, { kind: "pass", pieceId, personId });
        others.push({ id: pieceId, name });
      }
      return { acts, others: [...new Map(others.map((other) => [other.id, other])).values()] };
    }
    /** Each photo, recording or film among `things` that could be shown or played now. */
    function mediaActs(things: readonly { readonly id: string }[]): PlayMedia[] {
      const { state } = current();
      if (
        !policy.entities.some(({ media }) => media) &&
        !state.entities.some(({ archetypeId }) => isBroughtArchetype(archetypeId))
      )
        return [];
      return things.flatMap(({ id }) => {
        const act: PlayMedia = { kind: "play", objectId: decodeOpaqueId(id, "ObjectId") };
        return decide(act).ok ? [act] : [];
      });
    }
    /** Whether `objectId` opens, so that a bar can shut it. */
    function opensUp(state: WorldState, objectId: string) {
      const entity = state.entities.find((item) => item.objectId === objectId);
      return (
        entityOf(objectId)?.targetUses?.includes("open") ||
        policy.mobility?.archetypes.some(
          ({ id, container }) => container && id === entity?.archetypeId.split("@")[0],
        ) ||
        false
      );
    }
    /** An act, examine or none ruling: the named act played as itself, or no turn at all. */
    function refereeAct(input: Extract<GameAction, { kind: "referee" }>) {
      if (departed) return read(gone());
      const menu = refereeMenu(input);
      // A menu the game refuses is refused as any act is, naming another visitor's change.
      if (!menu.ok) return undefined;
      const choice = chosenOffer(menu.request, input.ruling);
      if (!choice) return undefined;
      if (!("kind" in choice)) return read(choice.refusal);
      if (choice.kind === "examine")
        return examinedAnswer(read(), choice, menu.request.scene.things);
      return playedAnswer(game.act(withAnswer(choice.act, input)), choice.act);
    }
    function referee(input: RefereeInput) {
      if (departed) return { ok: false, refusal: gone() } as const;
      const menu = refereeMenu(input);
      if (!menu.ok) return clonePlain({ ok: false, refusal: menu.refusal } as const);
      return clonePlain({ ok: true, request: menu.request } as const);
    }
    /** The visitor `id` as others know them, from the journal entry that brought them in. */
    function journaledPerson(id: string) {
      const entry = journal.find(
        (entry) => (entry.kind === "started" || entry.kind === "joined") && entry.guestId === id,
      );
      const named =
        entry && "name" in entry && entry.name !== undefined ? { name: entry.name } : {};
      return personOf({ ...named, ordinal: ordinalOf(journal, id) });
    }
    const theThing = (id: string) => reading(entityOf(id) ?? { name: "thing" });
    /** Whether another visitor claimed the thing and has not let `by` damage it. */
    function spared(book: Book, id: string, by: string) {
      const claimer = book.claims.get(id);
      return (
        together() && !!claimer && claimer !== by && !book.allowed.get(id)?.includes(by as string)
      );
    }
    /** In a shared game, a thing another visitor claimed is damaged only with their yes. */
    function guarded(book: Book, id: string) {
      const claimer = book.claims.get(id);
      if (!claimer || !spared(book, id, guestId)) return undefined;
      return {
        ok: false,
        code: "not-yours",
        reason: `${capitalized(theThing(id))} is ${journaledPerson(claimer).name}'s; they have not let you damage it.`,
      } as const;
    }
    /** The thing barring `id` shut, while it still lies loose where it was laid. */
    function barOf(
      before: { readonly book: Book; readonly state: WorldState } & MobilityState,
      id: string,
    ) {
      const bar = before.book.bars.get(id);
      const board = before.state.entities.find(({ objectId }) => objectId === bar);
      const target = before.state.entities.find(({ objectId }) => objectId === id);
      if (!bar || !board || !target || board.spaceId !== target.spaceId) return undefined;
      if (
        board.containment?.containerId ||
        before.possessions.some(({ objectId }) => objectId === bar)
      )
        return undefined;
      return bar;
    }
    const barred = (id: string, bar: string) =>
      ({
        ok: false,
        code: "barred",
        reason: `${capitalized(theThing(id))} is barred by ${theThing(bar)}.`,
      }) as const;
    /** The test of skill that covers an act's event, if the pack declares one. */
    function testOf(event: Parameters<typeof isGameFact>[0]) {
      return isGameFact(event) ? skillTests.find(({ act }) => matches(act, event)) : undefined;
    }
    /** Whether an act moves or changes anything another visitor holds. */
    function takesFromAnother(
      before: Pick<Turn, "state" | "possessions">,
      after: Pick<Turn, "state" | "possessions">,
    ) {
      const entity = (turn: Pick<Turn, "state">, id: ObjectId) =>
        canonicalSerialize(turn.state.entities.find(({ objectId }) => objectId === id) ?? null);
      return before.possessions.some(
        ({ objectId, holder }) =>
          holder.kind === "persona" &&
          holder.personaId !== personaId &&
          (!after.possessions.some(
            (held) =>
              held.objectId === objectId &&
              canonicalSerialize(held.holder) === canonicalSerialize(holder),
          ) ||
            entity(before, objectId) !== entity(after, objectId)),
      );
    }
    /**
     * The rules decide the act first; only an act they allow, and a test covers, takes a result:
     * the app's claim, or the fair one without it. A result that does not happen leaves the world
     * as it was. No claim can reach an effect the act itself does not have.
     */
    function decide(input: GameAction) {
      const claim = input.kind === "try" ? input.result : undefined;
      const plain = input.kind === "try" ? input.action : input;
      if ((plain as GameAction).kind === "try") return { ok: false, ...noSkillTest } as const;
      if (claim !== undefined && !SKILL_RESULTS.includes(claim))
        return { ok: false, ...unknownSkillResult } as const;
      const decided = decideAct(plain);
      if (!decided.ok) return decided;
      const test = testOf(decided.event);
      if (!test) return claim ? ({ ok: false, ...noSkillTest } as const) : decided;
      if (claim && takesFromAnother(decided.before, decided))
        return { ok: false, ...skillNotYours } as const;
      const result = claim ?? "fair";
      const outcome = test[result];
      const skill: SkillRecord = {
        test: test.id,
        result,
        source: claim ? "app-claim" : "fair-default",
        by: guestId,
      };
      const fact = { kind: "skill", test: test.id, result } as const;
      if (outcome.happens) return { ...decided, skill, outcome, fact };
      const { before } = decided;
      return {
        ...decided,
        event: fact,
        deed: { kind: "other" } as WitnessedDeed,
        ruling: undefined,
        speech: undefined,
        media: undefined,
        used: undefined,
        facts: [],
        spaceId: before.spaceId,
        state: before.state,
        senses: before.senses,
        possessions: before.possessions,
        latches: before.latches,
        braces: before.braces,
        aboard: before.aboard,
        found: undefined,
        helping: before.helping ?? NO_HELP,
        moves: new Map<string, SpaceId>(),
        book: before.book,
        elements: before.elements,
        matter: [],
        changed: [],
        learned: undefined,
        skill,
        outcome,
        fact,
      };
    }
    /** Where each member stands once an act is taken: its actor, and any it carried along. */
    function placedAfter(act: {
      readonly spaceId: SpaceId;
      readonly moves: ReadonlyMap<string, SpaceId>;
    }) {
      const placed = new Map(turns[turns.length - 1]!.places).set(guestId, act.spaceId);
      for (const [other, place] of act.moves) placed.set(other, place);
      return placed;
    }
    /** What each result of the test an act takes would cause, worked out before any try. */
    function skillTest(input: PlainGameAction): SkillPreview {
      const act = decideAct(input);
      if (!act.ok) return { ok: false, refusal: { code: act.code, reason: act.reason } };
      const test = testOf(act.event);
      if (!test) return { ok: false, refusal: noSkillTest };
      if (takesFromAnother(act.before, act)) return { ok: false, refusal: skillNotYours };
      const { earned } = act.before;
      const results = Object.fromEntries(
        (["good", "fair", "poor"] as const).map((result) => {
          const { happens, words } = test[result];
          const fact = { kind: "skill", test: test.id, result } as const;
          // A result that happens also changes the standing sounds its act changes, as taking it would.
          const sounds = happens
            ? hearingsOf(
                journal.length + 1,
                act.before,
                placedAfter(act),
                act.state,
                act.senses,
              ).map(({ kind, soundId }) => ({ kind, soundId }) as const)
            : [];
          const events = happens ? [act.event, fact, ...sounds] : [fact];
          const pays = points.flatMap(({ id, when }) =>
            !earned.some((point) => point.id === id) && events.some((event) => matches(when, event))
              ? [id]
              : [],
          );
          const all = [...earned.map(({ id }) => id), ...pays];
          const won =
            !!win &&
            ("points" in win
              ? win.points.every((id) => all.includes(id))
              : events.some((event) => matches(win, event)));
          return [result, { happens, words, points: pays, won }];
        }),
      ) as unknown as Record<SkillResult, SkillConsequence>;
      return { ok: true, test: { id: test.id, does: test.does, results } };
    }
    function decideAct(input: PlainGameAction) {
      if (departed) return { ok: false, ...gone() } as const;
      const before = current();
      const policy = seenPolicy(before);
      // A carrying world weighs things as they are now: broken into pieces, worn or mended.
      const carrier = policy.carrying ? { ...policy, facts: liveFacts(before.book) } : policy;
      const stop = blocked();
      if (stop) return { ok: false, ...stop } as const;
      const own = holderOf({ guestId });
      const knows = (holder: string, id: string) =>
        before.knows.get(holder)?.some((known) => known.id === id) ?? false;
      const level = before.tired.get(guestId) ?? 0;
      // Tiredness stops work alone: walking, talking and looking are never refused for it.
      if (tiredness && working(input) && level >= tiredness.limit)
        return {
          ok: false,
          code: "tired",
          reason: "You are too tired for that work. Rest, warm yourself or eat first.",
        } as const;
      const notHere = (id: string) =>
        ({
          ok: false,
          code: "not-present",
          reason: `${capitalized(called(entityOf(id)!))} is not here.`,
        }) as const;
      let learned: { readonly holder: string; readonly record: KnowHowRecord } | undefined;
      const { kind } = input;
      let action: GameAction;
      const visitor = visitorOf(before);
      let { spaceId, state, possessions } = before;
      const resolve = resolverOf(before);
      let event: GameFact | CharacterFact | RefereeEvent | RecallEvent | ElementEvent;
      let deed: WitnessedDeed = { kind: "other" };
      let ruling: RefereeAnswer | undefined;
      let speech: PrivateGameSpeech[] | undefined;
      let media: GameAnswer["media"];
      let used: ObjectId | undefined;
      let senses = before.senses;
      let facts: readonly VisitorSenseFact[] = [];
      let found: GameAnswer["found"];
      let { holdings } = before;
      // A piece the visitor does not hold, another visitor's too, is refused alike.
      const hand = holdings?.hands.get(guestId) ?? [];
      const notHeld = {
        ok: false,
        code: "not-held",
        reason: "You hold no such piece.",
      } as const;
      let element: ElementAct | undefined;
      // Ash is no tool, container, light or page any more.
      const worked =
        kind === "use"
          ? [input.toolId, input.targetId]
          : kind === "put"
            ? [input.containerId]
            : kind === "light"
              ? [input.target]
              : kind === "force"
                ? [input.toolId]
                : kind === "read" || kind === "brace"
                  ? [input.objectId]
                  : [];
      for (const operand of worked) {
        const thing = operand === undefined ? undefined : resolve(operand as ObjectId);
        if (thing?.ok && isAsh(before.book, thing.objectId))
          return {
            ok: false,
            code: "burned-away",
            reason: `${capitalized(theThing(thing.objectId))} has burned to ash.`,
          } as const;
      }
      let helping = before.helping ?? NO_HELP;
      // Others whose place the action changes: a lift's partner, or a visitor given a leg up.
      const moves = new Map<string, SpaceId>();
      let { book } = before;
      const changed: { readonly objectId: string; readonly step: ConditionStep }[] = [];
      /** Move `id` on by `steps` for this act, breaking it into pieces at broken. */
      const strained = (id: string, steps: number, how: DamageChange["how"]) => {
        const result = strain({ book, state, possessions }, id, steps, how, kind, guestId);
        ({ book, state, possessions } = result);
        if (result.changed) changed.push(result.changed);
      };
      /** One more use of `id` as a tool: every so many uses wear it a step. */
      const worn = (id: string) => {
        const matter = matterOf(book, id);
        if (!matter) return;
        const live = liveOf(book, id, matter);
        book = { ...book, live: withEntry(book.live, id, { ...live, uses: live.uses + 1 }) };
        strained(id, wearSteps(matter, live.uses + 1), "wear");
      };
      const inView = () => visitorInView(policy, { state, possessions }, { personaId }, spaceId);
      /** The bar on anything enclosing `id`, at any depth: a barred chest keeps what it holds. */
      const enclosedBar = (id: string) => {
        const holderOf = (at: string) =>
          before.state.entities.find(({ objectId }) => objectId === at)?.containment?.containerId;
        const passed = new Set<string>();
        for (let at = holderOf(id); at && !passed.has(at); at = holderOf(at)) {
          passed.add(at);
          const bar = barOf(before, at);
          if (!bar) continue;
          // A holder the visitor has not discovered is never named to them.
          const item = entityOf(at);
          if (
            item?.discoverBy &&
            !visitorItem(policy, { personaId, senses: before.senses }, item, true)
          )
            return {
              ok: false,
              code: "barred",
              reason: `What holds ${theThing(id)} is barred shut.`,
            } as const;
          return barred(at, bar);
        }
        return undefined;
      };
      /**
       * A pack's own use that marks or breaks a thing is damage too: any change to its mark or
       * break, a stronger mark on a marked thing included, is guarded like a blow and on record.
       * A thing with a mass and a material that it breaks goes through `strain` to broken, like a
       * blow: its pieces replace it, what it held spills, and its claim, bars and `restore` follow.
       * A thing with no mass or material has nothing to make pieces from: it stays as the pack's
       * broken thing, a wreck with no pieces that the world's owner can still put back. A thing
       * whose condition the author sealed refuses the whole act, before any claim is checked.
       */
      const usedOn = (id: string, was: WorldState) => {
        const conditionIn = (world: WorldState) =>
          world.entities.find(({ objectId }) => objectId === id)?.useCondition;
        const stepOf = (condition: ReturnType<typeof conditionIn>) =>
          condition?.broken ? "broken" : condition?.mark ? "marked" : "whole";
        const previous = conditionIn(was);
        const next = conditionIn(state);
        if (previous?.mark === next?.mark && !previous?.broken === !next?.broken) return undefined;
        // The author's sealed condition is final, for everyone: the whole act is refused.
        if (factOf(id, "condition")?.status === "sealed")
          return {
            ok: false,
            code: "sealed",
            reason: `${capitalized(theThing(id))} cannot be marked or broken.`,
          } as const;
        const refusal = guarded(book, id);
        if (refusal) return refusal;
        const matter = matterOf(book, id);
        const live = matter && liveOf(book, id, matter);
        // A thing with a mass and a material keeps its condition on the live step that strain,
        // mend and the facts read: a mark moves it to marked, never back from cracked.
        const from = live ? live.step : stepOf(previous);
        const marked = stepOf(next);
        const to =
          live && marked !== "broken" && next?.mark
            ? CONDITION_STEPS[
                Math.max(CONDITION_STEPS.indexOf(from), CONDITION_STEPS.indexOf("marked"))
              ]!
            : marked;
        const entity = was.entities.find(({ objectId }) => objectId === id)!;
        if (live && to !== "broken") {
          book = {
            ...book,
            live: withEntry(book.live, id, { ...live, step: to }),
            changes: [
              ...book.changes,
              { cause: PENDING, by: guestId, act: kind, thing: id, how: "blow", from, to },
            ],
          };
          return undefined;
        }
        if (to === "broken" && matter) {
          // It breaks as it was before the use: the wreck puts back the thing it was.
          const unbroken = {
            ...state,
            entities: state.entities.map((item) => (item.objectId === id ? entity : item)),
          };
          const result = strain(
            { book, state: unbroken, possessions },
            id,
            CONDITION_STEPS.length,
            "blow",
            kind,
            guestId,
          );
          if (result.changed) {
            ({ book, state, possessions } = result);
            changed.push(result.changed);
            return undefined;
          }
        }
        const claim = book.claims.get(id);
        const allowed = book.allowed.get(id);
        book = {
          ...book,
          wrecks:
            to === "broken"
              ? withEntry(book.wrecks, id, {
                  entity,
                  ...(book.live.has(id) && { live: book.live.get(id)! }),
                  pieces: [],
                  ...(claim && { claim }),
                  ...(allowed && { allowed }),
                })
              : book.wrecks,
          changes: [
            ...book.changes,
            { cause: PENDING, by: guestId, act: kind, thing: id, how: "blow", from, to },
          ],
        };
        return undefined;
      };
      /** The world as this act leaves it, for the elements to act on. */
      const elementWorld = (since = before.book): ElementWorld => {
        const where = whereabouts({ state, possessions });
        const fresh = [...book.wrecks].filter(([id]) => !since.wrecks.has(id));
        return {
          where,
          was: whereabouts(before),
          actor: guestId,
          broken: new Set([...book.wrecks.keys()].filter((id) => where.has(id))),
          pieces: new Map(
            fresh.flatMap(([id, wreck]) => wreck.pieces.map((piece) => [piece, id] as const)),
          ),
          ...(event.kind === "restored" && { restored: event.objectId }),
          mass: (id) => massOf(book, id),
          placedBy: (id) => {
            for (let at: string | undefined = id; at; at = where.get(at)?.container) {
              const holder = where.get(at)?.holder;
              if (holder) return holder;
            }
            return before.carried?.get(id as ObjectId);
          },
          spared: (id, by) => spared(book, id, by),
          upholds: (id, by, alight) => {
            const world = { book, state, possessions };
            if (!together() || !ordered.some((part) => part.id === id)) return false;
            const doomed = downWithout(world, alight);
            return downWithout(world, [...alight, id]).some(
              (thing) => thing !== id && !doomed.includes(thing) && spared(book, thing, by),
            );
          },
        };
      };
      const inHands = (id: string) =>
        visitorInventory(possessions, personaId).includes(id as ObjectId);
      /** A pour, or a carried thing held to another: what it does to them, or why it cannot. */
      const elementAct = (
        input: Extract<GameAction, { kind: "pour" } | { kind: "hold"; targetId: ObjectId }>,
      ) => {
        const first = resolve(input.objectId);
        if (!first.ok) return first;
        const other = input.kind === "pour" ? input.into : input.targetId;
        const second = other === undefined ? undefined : resolve(other);
        if (second && !second.ok) return second;
        const { objectId } = first;
        if (!inHands(objectId))
          return {
            ok: false,
            code: "not-carried",
            reason: `You are not carrying ${theThing(objectId)}.`,
          } as const;
        const burns = (id: string) => before.elements?.things[id]?.heat === "burning";
        if (input.kind === "hold") {
          const targetId = second!.objectId;
          const lit = senses.burning.includes(objectId);
          const refusal = lit || burns(objectId) ? guarded(book, targetId) : undefined;
          if (refusal) return refusal;
          return {
            ok: true,
            action: { kind: "hold", objectId: input.objectId, targetId: input.targetId },
            element: { kind: "hold", objectId, targetId, lit },
            event: { kind: "held", objectId, targetId },
          } as const;
        }
        // Emptying a claimed holder, or wetting a claimed thing that is not on fire, takes a yes.
        const wets = second && !elementsOf?.capacity.has(second.objectId);
        const refusal =
          guarded(book, objectId) ??
          (wets && !burns(second.objectId) ? guarded(book, second.objectId) : undefined);
        if (refusal) return refusal;
        const into = second && { into: second.objectId };
        return {
          ok: true,
          action: {
            kind: "pour",
            objectId: input.objectId,
            ...(input.into !== undefined && { into: input.into }),
          },
          element: { kind: "pour", objectId, ...into, spaceId },
          event: { kind: "poured", objectId, ...into },
        } as const;
      };
      let latches = before.latches;
      let braces = before.braces;
      let aboard = before.aboard;
      const findCarrier = (handle: ObjectId) => {
        const resolved = resolve(handle);
        if (!resolved.ok) return resolved;
        const id = resolved.objectId;
        const root = state.entities.find((e) => e.objectId === id);
        if (
          !policy.carrying ||
          !root ||
          root.containment?.kind !== "object" ||
          root.containment.containerId ||
          !liesHere(before, id) ||
          !inView()?.has(id) ||
          book.wrecks.has(id) ||
          root.useCondition?.broken ||
          !factOf(id, "propulsion")?.value
        )
          return unchanged("target-unreachable", "There is no usable carrier in reach.");
        if (activeBraces(before).some((brace) => brace.objectId === id))
          return unchanged("barred", "The carrier is braced against a way.");
        return resolved;
      };
      const unchanged = (code: string, reason: string) => ({ ok: false, code, reason }) as const;
      switch (kind) {
        case "disembark": {
          const target = resolve(input.objectId);
          if (!target.ok) return target;
          if (aboard?.get(guestId) !== target.objectId)
            return unchanged("not-held", "You are not aboard that carrier.");
          const next = new Map(aboard);
          next.delete(guestId);
          aboard = next;
          action = { kind, objectId: input.objectId };
          event = { kind: "disembarked", objectId: target.objectId };
          break;
        }
        case "board":
        case "tip": {
          const target = findCarrier(input.objectId);
          if (!target.ok) return target;
          const { objectId } = target;
          if (input.kind === "board") {
            if (aboard?.has(guestId) || visitor.shared.length)
              return unchanged("busy", "Leave your ride or let go first.");
            if (passengers(aboard, objectId).length >= Number(factOf(objectId, "seats")?.value))
              return unchanged("too-much", "There is no room aboard.");
            aboard = new Map(aboard).set(guestId, objectId);
            action = { kind: "board", objectId: input.objectId };
            event = { kind: "boarded", objectId };
          } else {
            const way = exitHere(before, input.exit);
            if (way === "dark") return tooDark;
            if (!way) return unchanged("unknown-exit", "There is no such way here.");
            const denied = guarded(book, objectId) ?? guardedHere(objectId, before);
            if (denied) return denied;
            const held = tieAcross(before, objectId);
            if (held) return holdRefusal(before, held);
            aboard = new Map([...(aboard ?? [])].filter(([, id]) => id !== objectId));
            braces = [...activeBraces(before), { objectId, spaceId, exit: input.exit }];
            action = { kind: "tip", objectId: input.objectId, exit: input.exit };
            event = { kind: "fastening", change: "braced" };
            deed = { kind: "brace", objectId, exit: input.exit };
          }
          break;
        }
        case "pull":
        case "row":
        case "drive":
        case "ride":
        case "move": {
          let carrierId: ObjectId | undefined;
          let riders: string[] = [];
          if (input.kind !== "move") {
            const target = findCarrier(input.objectId);
            if (!target.ok) return target;
            carrierId = target.objectId;
            if (factOf(carrierId, "propulsion")?.value !== kind)
              return unchanged("policy-denied", "The carrier does not move that way.");
            if (kind === "pull" ? aboard?.has(guestId) : aboard?.get(guestId) !== carrierId)
              return unchanged(
                "busy",
                kind === "pull" ? "Get off before pulling." : "Board the carrier first.",
              );
            const held = tieAcross(before, carrierId);
            if (held) return holdRefusal(before, held);
            const denial = guardedHere(carrierId, before);
            if (denial) return denial;
            riders = passengers(aboard, carrierId);
            action = { kind: input.kind, objectId: input.objectId, exit: input.exit };
          } else action = { kind: "move", exit: input.exit };
          const route = decideVisitorAction(
            carrier,
            spaceId,
            { kind: "move", exit: input.exit },
            {
              ...visitor,
              state,
            },
          );
          if (!route.ok) return route;
          // Only a way the visitor can find shows what holds it.
          const door = doorAt(before, input.exit);
          if (door && holds(door)) return holdRefusal(before, door);
          const exit = exitAt(before.spaceId, input.exit);
          const lift = helping.lifts.find(
            (lift) => lift.holder === guestId || isGuest(lift.partner, guestId),
          );
          const partner =
            lift && (lift.holder === guestId ? lift.partner : { guestId: lift.holder });
          // Whoever goes through the way cannot also be the one who stays to steady it.
          const going = [
            guestId,
            ...riders,
            ...(partner && "guestId" in partner ? [partner.guestId] : []),
          ];
          const needs =
            exit &&
            wayHelpDenial(exit, {
              legUp: false,
              steadied: steadiedAt(helping, before.spaceId, exit.name, going),
            });
          if (needs) return { ok: false, ...needs } as const;
          if (partner && "characterId" in partner)
            return {
              ok: false,
              code: "stays",
              reason: `${capitalized(nameOf(personFor(partner)))} will not leave this place. You could let go first.`,
            } as const;
          if (carrierId) {
            if (going.some((guest) => sharedOf(helping, guest).length))
              return unchanged("busy", "Let go of shared loads before travelling.");
            const denied = journeyDenial(
              carrier,
              before,
              carrierId,
              guestId,
              riders,
              route.spaceId,
              exit?.way,
            );
            if (denied) return { ok: false, ...denied } as const;
          }
          spaceId = route.spaceId;
          // The way bears both at once: each one's crossing counts what the other carries.
          const mateId =
            partner && "guestId" in partner
              ? decodeOpaqueId(partner.guestId, "WorldPersonaId")
              : undefined;
          const theirThings = mateId ? visitorInventory(possessions, mateId) : [];
          const mine = visitorInventory(possessions, personaId);
          if (carrierId || mine.length || visitor.shared.length) {
            const crossed = crossing(
              before,
              { ...visitor, ...(carrierId && { carrierId }), alongside: theirThings },
              spaceId,
              input.exit,
              book,
            );
            if (!crossed.ok) return crossed;
            ({ state, possessions } = crossed);
          }
          if (route.transition?.kind === "moved")
            senses = replayVisitorSense(senses, {
              ...route.transition,
              personaId,
            });
          // All replacements are local until every passenger and inventory has crossed.
          for (const rider of riders) {
            if (rider === guestId) continue;
            const other = decodeOpaqueId(rider, "WorldPersonaId");
            const crossed = crossing(
              { state, possessions },
              {
                personaId: other,
                senses,
                spaceId: before.spaceId,
                roles: ["visitor"],
                presentPersonas: [],
                shared: [],
                steadying: steadying(helping, { guestId: rider }),
              },
              spaceId,
              input.exit,
              book,
            );
            if (!crossed.ok)
              return { ...crossed, reason: "A passenger cannot cross that way." } as const;
            ({ state, possessions } = crossed);
            moves.set(rider, spaceId);
            if (route.transition?.kind === "moved")
              senses = replayVisitorSense(senses, { ...route.transition, personaId: other });
          }
          let alongside: Alongside | undefined;
          if (lift && partner) {
            const mate = personFor(partner);
            const theirs = crossing(
              { state, possessions },
              {
                personaId: mateId!,
                senses,
                spaceId: before.spaceId,
                roles: ["visitor"],
                presentPersonas: [],
                shared: [lift.objectId],
                steadying: steadying(helping, partner),
                alongside: mine,
              },
              spaceId,
              input.exit,
              book,
            );
            if (!theirs.ok)
              return {
                ...theirs,
                reason: `${mate.name} cannot come with you that way.`,
              } as const;
            ({ state, possessions } = theirs);
            moves.set(partner.guestId, spaceId);
            if (route.transition?.kind === "moved")
              senses = replayVisitorSense(senses, {
                ...route.transition,
                personaId: decodeOpaqueId(partner.guestId, "WorldPersonaId"),
              });
            alongside = {
              person: mate,
              from: before.spaceId,
              to: spaceId,
              text: `carried ${THING_MARK} through the way ${input.exit} with you`,
              objectId: lift.objectId,
            };
          }
          event = { kind: "moved", spaceId };
          deed = {
            kind: "move",
            ...(policy.carrying &&
              loadOf(before.state, before.possessions, before.book, before.helping).band !==
                "easy" && {
                laden: true,
              }),
            ...(alongside && { alongside }),
          };
          break;
        }
        case "put": {
          const object = resolve(input.objectId);
          if (!object.ok) return object;
          const container = resolve(input.containerId);
          if (!container.ok) return container;
          // What holds a thing is told only of one here: elsewhere the move refuses as ever.
          const near = within(before, object.objectId) && within(before, container.objectId);
          // A bar on the container, or on any container around it, keeps it shut.
          const bar = near && barOf(before, container.objectId);
          if (bar) return barred(container.objectId, bar);
          const shutIn = near && enclosedBar(container.objectId);
          if (shutIn) return shutIn;
          // A thing held to another goes into nothing carried, or the tie would walk off with it.
          const tied =
            !near || liesHere(before, container.objectId)
              ? undefined
              : tieAcross(before, object.objectId);
          if (tied) return holdRefusal(before, tied);
          // Every fastened lid around the container keeps it shut, the outermost too.
          const lid =
            near && shutLid(before, [container.objectId, ...enclosing(before, container.objectId)]);
          if (lid) return holdRefusal(before, lid);
          const result = decideVisitorMobility(carrier, before, visitor, {
            kind: "placeInContainer",
            objectId: object.objectId,
            containerId: container.objectId,
          });
          if (!result.ok) return result;
          ({ state, possessions } = result);
          const holding = matterOf(book, container.objectId);
          if (holding) {
            const inside = state.entities
              .filter((entity) => entity.containment?.containerId === container.objectId)
              .reduce((sum, entity) => sum + (massOf(book, entity.objectId) ?? 0), 0);
            const steps = loadSteps(holding, inside);
            const refusal = steps ? guarded(book, container.objectId) : undefined;
            if (refusal) return refusal;
            strained(container.objectId, steps, "load");
          }
          action = {
            kind,
            objectId: input.objectId,
            containerId: input.containerId,
          };
          event = {
            kind,
            objectId: object.objectId,
            containerId: container.objectId,
          };
          deed = event;
          break;
        }
        case "pickup":
        case "drop": {
          action = { kind, objectId: input.objectId };
          const target = resolve(action.objectId);
          if (!target.ok) return target;
          const { objectId } = target;
          if (
            kind === "pickup" &&
            policy.carrying &&
            factOf(objectId, "propulsion")?.value &&
            within(before, objectId)
          )
            return unchanged("too-much", "Use the carrier’s travel action instead.");
          const containerId =
            kind === "pickup"
              ? state.entities.find((entity) => entity.objectId === objectId)?.containment
                  ?.containerId
              : undefined;
          // What holds a thing is told only of one here: elsewhere the move refuses as ever.
          const watched = kind === "pickup" ? guardedHere(objectId, before) : undefined;
          if (watched) return watched;
          if (kind === "pickup" && within(before, objectId)) {
            // A bar on any container around it, at any depth, keeps it in.
            const shut = enclosedBar(objectId);
            if (shut) return shut;
            // A thing held to another, or holding one, stays; so does one shut in any fastened
            // container around it.
            const held =
              tieAcross(before, objectId) ?? shutLid(before, enclosing(before, objectId));
            if (held) return holdRefusal(before, held);
          }
          const result = decideVisitorMobility(
            carrier,
            before,
            visitor,
            containerId
              ? { kind: "removeFromContainer", objectId, containerId }
              : { kind, objectId },
          );
          if (!result.ok) {
            // Too much for one: name someone here who could lift it with the visitor.
            // Only in place of the last resort: a bag or a hand freed is the visitor's own way.
            const mate =
              result.code === "too-much" &&
              kind === "pickup" &&
              result.reason.endsWith(" You could leave it where it is.") &&
              [
                ...others(spaceId).map((member) => ({ guestId: member.guestId }) as Helper),
                ...characters
                  .filter(
                    (character) =>
                      standsAt(character) === spaceId && !character.declines?.help.includes("lift"),
                  )
                  .map(({ id }) => ({ characterId: id }) as Helper),
              ].find(
                (helper) =>
                  assist("lift", guestId, helper, { objectId }, { ...before, helping }).ok,
              );
            if (!mate) return result;
            return {
              ...result,
              reason: result.reason.replace(
                / You could leave it where it is\.$/u,
                ` You could ask ${nameOf(personFor(mate))} to help lift it.`,
              ),
            } as const;
          }
          ({ state, possessions } = result);
          // A thing taken up no longer bars what it was laid across.
          if (kind === "pickup")
            book = { ...book, bars: without(book.bars, (_, bar) => bar === objectId) };
          const dropped = kind === "drop" && matterOf(book, objectId);
          if (dropped) {
            const steps = fallSteps(dropped);
            const refusal = steps ? guarded(book, objectId) : undefined;
            if (refusal) return refusal;
            strained(objectId, steps, "fall");
          }
          event = { kind: action.kind, objectId: target.objectId };
          deed = event;
          break;
        }
        case "use": {
          action = {
            kind,
            toolId: input.toolId,
            targetId: input.targetId,
            use: input.use,
          };
          const tool = resolve(action.toolId);
          const target = resolve(action.targetId);
          if (!target.ok && target.code === "group") return target;
          if (!tool.ok) return tool;
          if (!target.ok) return target;
          const bar =
            action.use === "open" &&
            within(before, target.objectId) &&
            barOf(before, target.objectId);
          if (bar) return barred(target.objectId, bar);
          const result = decideVisitorUse(policy, before, visitor, {
            ...action,
            toolId: tool.objectId,
            targetId: target.objectId,
          });
          if (!result.ok) return result;
          const unknown = lacking(before, own, input.use, target.objectId);
          if (unknown) return { ok: false, ...lacks(unknown) } as const;
          state = result.state;
          const damage = usedOn(target.objectId, before.state);
          if (damage) return damage;
          used = tool.objectId;
          event = { kind: "use", targetId: target.objectId, use: action.use };
          deed = {
            kind: "use",
            toolId: tool.objectId,
            targetId: target.objectId,
          };
          break;
        }
        case "hit": {
          action = { kind, toolId: input.toolId, targetId: input.targetId };
          const tool = resolve(input.toolId);
          if (!tool.ok) return tool;
          if (!inHands(tool.objectId))
            return { ok: false, code: "not-held", reason: "Carry the tool you hit with." } as const;
          const weight = matterOf(book, tool.objectId);
          if (!weight)
            return {
              ok: false,
              code: "no-matter",
              reason: `Nothing is known of what ${theThing(tool.objectId)} is made of.`,
            } as const;
          const person = members.find(
            (member) => member.guestId !== guestId && personOf(member).id === input.targetId,
          );
          if (person) {
            if (!policy.game?.harm)
              return {
                ok: false,
                code: "no-harm",
                reason: "Nobody's body can be harmed in this game.",
              } as const;
            const recipient = addressee(input.targetId, spaceId);
            if (!recipient.ok) return recipient;
            const wear = guarded(book, tool.objectId);
            if (wear) return wear;
            const was = book.bodies.get(person.guestId);
            const now = was ? "hurt" : "bruised";
            if (was !== now)
              book = {
                ...book,
                bodies: withEntry(book.bodies, person.guestId, now),
                changes: [
                  ...book.changes,
                  {
                    cause: PENDING,
                    by: guestId,
                    act: kind,
                    thing: recipient.person.id,
                    how: "blow",
                    from: was ?? "unhurt",
                    to: now,
                  },
                ],
              };
            worn(tool.objectId);
            event = { kind: "hit", targetId: recipient.person.id };
            deed = { kind: "hit", toolId: tool.objectId, person: recipient.person };
            break;
          }
          const target = resolve(input.targetId as ObjectId);
          if (!target.ok) return target;
          if (bodies.has(target.objectId))
            return {
              ok: false,
              code: "no-harm",
              reason: `${capitalized(theThing(target.objectId))} is a person, not a thing to break.`,
            } as const;
          if (target.objectId === tool.objectId)
            return {
              ok: false,
              code: "same-object",
              reason: "Choose a different target.",
            } as const;
          if (!inView()?.has(target.objectId))
            return {
              ok: false,
              code: "target-unreachable",
              reason: "Choose a thing within reach.",
            } as const;
          const shut = enclosedBar(target.objectId);
          if (shut) return shut;
          const struck = matterOf(book, target.objectId);
          if (!struck)
            return {
              ok: false,
              code: "no-matter",
              reason: `Nothing is known of what ${theThing(target.objectId)} is made of.`,
            } as const;
          const refusal = guarded(book, target.objectId) ?? guarded(book, tool.objectId);
          if (refusal) return refusal;
          strained(target.objectId, blowSteps(weight, struck), "blow");
          worn(tool.objectId);
          event = { kind: "hit", targetId: target.objectId };
          deed = { kind: "hit", toolId: tool.objectId, targetId: target.objectId };
          break;
        }
        case "mend": {
          action = {
            kind,
            targetId: input.targetId,
            materialId: input.materialId,
            toolId: input.toolId,
          };
          const target = resolve(input.targetId);
          if (!target.ok) return target;
          const stuff = resolve(input.materialId);
          if (!stuff.ok) return stuff;
          const tool = resolve(input.toolId);
          if (!tool.ok) return tool;
          if (!inHands(tool.objectId))
            return {
              ok: false,
              code: "not-held",
              reason: "Carry the tool you mend with.",
            } as const;
          const reach = inView();
          if (![target.objectId, stuff.objectId].every((id) => reach?.has(id)))
            return {
              ok: false,
              code: "target-unreachable",
              reason: "The thing to mend and what you mend it with must be within reach.",
            } as const;
          const shut = enclosedBar(target.objectId) ?? enclosedBar(stuff.objectId);
          if (shut) return shut;
          if (new Set([target.objectId, stuff.objectId, tool.objectId]).size < 3)
            return {
              ok: false,
              code: "same-object",
              reason: "Mend a thing with another thing, using a third as the tool.",
            } as const;
          const mended = matterOf(book, target.objectId);
          const material = matterOf(book, stuff.objectId);
          const by = matterOf(book, tool.objectId);
          const unknown = [target, stuff, tool].find((_, index) => ![mended, material, by][index]);
          if (unknown?.ok)
            return {
              ok: false,
              code: "no-matter",
              reason: `Nothing is known of what ${theThing(unknown.objectId)} is made of.`,
            } as const;
          const live = liveOf(book, target.objectId, mended!);
          const knows = factOf(VISITOR_BODY, "mends")?.value;
          const refusal =
            mendRefusal(
              { ...mended!, name: entityOf(target.objectId)!.name, step: live.step },
              { ...material!, name: entityOf(stuff.objectId)!.name },
              { ...by!, name: entityOf(tool.objectId)!.name },
              Array.isArray(knows) ? knows : [],
            ) ??
            guarded(book, stuff.objectId) ??
            guarded(book, tool.objectId);
          if (refusal) return { ok: false, ...refusal } as const;
          // The author's sealed condition or mass is final: no mend changes it.
          if (
            ["condition", "mass"].some((fact) => factOf(target.objectId, fact)?.status === "sealed")
          )
            return {
              ok: false,
              code: "sealed",
              reason: `${capitalized(theThing(target.objectId))} cannot be mended.`,
            } as const;
          // Material that holds things is emptied first: what it holds is never lost with it.
          if (state.entities.some((item) => item.containment?.containerId === stuff.objectId))
            return {
              ok: false,
              code: "not-empty",
              reason: `Empty ${theThing(stuff.objectId)} first.`,
            } as const;
          // Material chained, nailed or locked to another thing is loosed first, or the tie
          // would be left holding nothing.
          const tied = tieAcross(before, stuff.objectId);
          if (tied) return holdRefusal(before, tied);
          // What mends a thing becomes part of it: it leaves the world and its mass joins. The
          // mend repairs a pack's mark and its cause; whether it was opened or used up stays.
          state = {
            ...state,
            entities: state.entities.flatMap((item) => {
              if (item.objectId === stuff.objectId) return [];
              if (item.objectId !== target.objectId || !item.useCondition?.mark) return [item];
              const { useCondition: _condition, ...rest } = item;
              const { mark: _mark, damageEventId: _cause, ...kept } = item.useCondition;
              return [{ ...rest, ...(Object.keys(kept).length && { useCondition: kept }) }];
            }),
          };
          possessions = possessions.filter(({ objectId }) => objectId !== stuff.objectId);
          book = {
            ...book,
            live: withEntry(
              without(book.live, (key) => key === stuff.objectId),
              target.objectId,
              {
                ...live,
                step: "whole",
                mended: true,
                mass: live.mass + material!.mass,
              },
            ),
            bars: without(
              book.bars,
              (key, bar) => key === stuff.objectId || bar === stuff.objectId,
            ),
            changes: [
              ...book.changes,
              {
                cause: PENDING,
                by: guestId,
                act: kind,
                thing: target.objectId,
                how: "mend",
                from: live.step,
                to: "whole",
                used: stuff.objectId,
              },
            ],
          };
          // In a carrying world the mended thing weighs more: whoever holds it and whatever
          // holds it must still bear it, else the mend is refused.
          if (policy.carrying) {
            const heavier = { ...policy, facts: liveFacts(book) };
            const holder = state.entities.find(({ objectId }) => objectId === target.objectId)
              ?.containment?.containerId;
            if (holder) {
              const loose = {
                ...state,
                entities: state.entities.map((item) => {
                  if (item.objectId !== target.objectId) return item;
                  const { containerId: _container, ...free } = item.containment!;
                  return { ...item, containment: free };
                }),
              };
              const misfit = fitDenial(heavier, loose, target.objectId, holder);
              if (misfit)
                return {
                  ok: false,
                  code: "does-not-fit",
                  reason: `Mended, ${theThing(target.objectId)} would weigh too much for what holds it.`,
                } as const;
            }
            if (
              loadOf(state, possessions, book, before.helping).band === "too-much" &&
              loadOf(before.state, before.possessions, before.book, before.helping).band !==
                "too-much"
            )
              return {
                ok: false,
                code: "too-much",
                reason: `Mended, ${theThing(target.objectId)} would be too much for you to carry.`,
              } as const;
          }
          changed.push({ objectId: target.objectId, step: "whole" });
          worn(tool.objectId);
          event = { kind: "mended", targetId: target.objectId };
          deed = { kind: "mend", targetId: target.objectId, materialId: stuff.objectId };
          break;
        }
        case "bar": {
          action = { kind, objectId: input.objectId, targetId: input.targetId };
          const board = resolve(input.objectId);
          if (!board.ok) return board;
          const target = resolve(input.targetId);
          if (!target.ok) return target;
          const reach = inView();
          if (![board.objectId, target.objectId].every((id) => reach?.has(id)))
            return {
              ok: false,
              code: "target-unreachable",
              reason: "Both things must be within reach.",
            } as const;
          const shut = enclosedBar(board.objectId) ?? enclosedBar(target.objectId);
          if (shut) return shut;
          if (board.objectId === target.objectId)
            return {
              ok: false,
              code: "same-object",
              reason: "Choose a different target.",
            } as const;
          const matter = matterOf(book, board.objectId);
          const size = factOf(board.objectId, "size")?.value;
          if (!matter || !canBar({ ...matter, ...(typeof size === "string" && { size }) }))
            return {
              ok: false,
              code: "cannot-bar",
              reason: `${capitalized(theThing(board.objectId))} is too small or too soft to bar anything.`,
            } as const;
          const entity = state.entities.find(({ objectId }) => objectId === target.objectId)!;
          if (!opensUp(state, target.objectId) || entity.containment?.containerId)
            return {
              ok: false,
              code: "nothing-to-bar",
              reason: `${capitalized(theThing(target.objectId))} has nothing to bar shut.`,
            } as const;
          if (inHands(board.objectId)) {
            const laid = decideVisitorMobility(carrier, { state, possessions }, visitor, {
              kind: "drop",
              objectId: board.objectId,
            });
            if (!laid.ok) return laid;
            ({ state, possessions } = laid);
          } else if (
            state.entities.find(({ objectId }) => objectId === board.objectId)?.containment
              ?.containerId
          )
            return {
              ok: false,
              code: "target-unreachable",
              reason: `Take ${theThing(board.objectId)} out first.`,
            } as const;
          book = { ...book, bars: withEntry(book.bars, target.objectId, board.objectId) };
          event = { kind: "barred", objectId: board.objectId, targetId: target.objectId };
          deed = { kind: "bar", objectId: board.objectId, targetId: target.objectId };
          break;
        }
        case "claim": {
          action = { kind, objectId: input.objectId };
          const thing = resolve(input.objectId);
          if (!thing.ok) return thing;
          if (!inView()?.has(thing.objectId))
            return {
              ok: false,
              code: "target-unreachable",
              reason: "Choose a thing within reach.",
            } as const;
          const shut = enclosedBar(thing.objectId);
          if (shut) return shut;
          const claimer = book.claims.get(thing.objectId);
          if (claimer)
            return {
              ok: false,
              code: "claimed",
              reason:
                claimer === guestId
                  ? `${capitalized(theThing(thing.objectId))} is already yours.`
                  : `${capitalized(theThing(thing.objectId))} is already ${journaledPerson(claimer).name}'s.`,
            } as const;
          book = { ...book, claims: withEntry(book.claims, thing.objectId, guestId) };
          event = { kind: "claimed", objectId: thing.objectId };
          deed = { kind: "claim", objectId: thing.objectId };
          break;
        }
        case "allow": {
          action = { kind, objectId: input.objectId, personId: input.personId };
          const thing = resolve(input.objectId);
          if (!thing.ok) return thing;
          if (book.claims.get(thing.objectId) !== guestId)
            return {
              ok: false,
              code: "not-yours",
              reason: `${capitalized(theThing(thing.objectId))} is not yours to allow.`,
            } as const;
          const member = members.find(
            (member) => member.guestId !== guestId && personOf(member).id === input.personId,
          );
          if (!member) return { ok: false, ...refuse("unknown-visitor") } as const;
          const already = book.allowed.get(thing.objectId) ?? [];
          if (!already.includes(member.guestId))
            book = {
              ...book,
              allowed: withEntry(book.allowed, thing.objectId, [...already, member.guestId]),
            };
          event = { kind: "allowed", objectId: thing.objectId };
          break;
        }
        case "restore": {
          action = { kind, objectId: input.objectId };
          if (journal[0]?.kind !== "started" || journal[0].guestId !== guestId)
            return {
              ok: false,
              code: "not-owner",
              reason: "Only the visitor who started this game can put things back.",
            } as const;
          const wanted = String(input.objectId).trim().toLowerCase();
          // A broken thing first; else a fallen part that lies whole.
          const named = (ids: readonly string[]) =>
            ids.find((id) => id === input.objectId) ??
            ids.find((id) => entityOf(id)?.name.trim().toLowerCase() === wanted);
          const present = (id: string) => state.entities.some(({ objectId }) => objectId === id);
          const id =
            named([...book.wrecks.keys()]) ?? named([...book.fallen.keys()].filter(present));
          if (!id)
            return {
              ok: false,
              code: "not-broken",
              reason: "Nothing broken or fallen here goes by that name.",
            } as const;
          if (book.wrecks.has(id))
            ({ book, state, possessions } = putBack({ book, state, possessions }, id, guestId));
          else {
            // A fallen part stands again where it stood, once something holds it up there.
            const upright = (id: string) => stands({ book, state, possessions }, id);
            const part = ordered.find((part) => part.id === id)!;
            if (part.restsOn.length + part.joinedTo.length > 0 && !holdersOf(part, upright).length)
              return {
                ok: false,
                code: "not-broken",
                reason: `Put back what held up ${theThing(id)} first.`,
              } as const;
            const stood = book.fallen.get(id)!;
            state = settleAt(state, id, stood);
            possessions = possessions.filter(({ objectId }) => objectId !== id);
            book = {
              ...book,
              fallen: without(book.fallen, (key) => key === id),
              changes: [
                ...book.changes,
                {
                  cause: PENDING,
                  by: guestId,
                  act: "restore",
                  thing: id,
                  how: "restore",
                  from: "fallen",
                  to: "standing",
                  place: stood.spaceId,
                },
              ],
            };
          }
          // Putting a part back never leaves the structure unsettled: refused when, with it
          // standing again, some part would carry more than it bears or hang from nothing.
          const after = (part: string) => stands({ book, state, possessions }, part);
          const overloaded = nextFall(ordered, after, (part) => massOf(book, part) ?? 0);
          if (overloaded)
            return {
              ok: false,
              code: "not-broken",
              reason: `${capitalized(theThing(overloaded.id))} could not bear ${theThing(id)} back yet; put back what held it first.`,
            } as const;
          event = { kind: "restored", objectId: id };
          deed = { kind: "restore", objectId: id };
          break;
        }
        case "listen":
        case "touch":
        case "light":
        case "extinguish": {
          action =
            kind === "light" || kind === "extinguish" ? { kind, target: input.target } : { kind };
          const result = decideVisitorSense(policy, before, visitor, action);
          if (!result.ok) return result;
          if (
            (action.kind === "light" || action.kind === "extinguish") &&
            !result.facts.some((fact) => fact.kind === "light-changed")
          ) {
            const target = resolveVisitorTarget(policy, before, visitor, action.target);
            const { name } = entityOf(target.ok ? target.objectId : undefined)!;
            return {
              ok: false,
              code: "light-unchanged",
              reason:
                action.kind === "light" ? `The ${name} is already lit.` : `The ${name} is not lit.`,
            } as const;
          }
          facts = result.facts;
          found = result.found;
          senses = facts.reduce(replayVisitorSense, senses);
          event = { kind: "sensed", sense: kind };
          const changed = facts.find((fact) => fact.kind === "light-changed");
          if ((action.kind === "light" || action.kind === "extinguish") && changed)
            deed = { kind: action.kind, objectId: changed.objectId };
          break;
        }
        case "give": {
          // Giving to a character is not part of private games' characters yet.
          if (characters.some(({ id }) => id === input.characterId)) return unknownCharacter;
          const recipient = addressee(input.characterId, spaceId);
          if (!recipient.ok) return recipient;
          const object = resolve(input.objectId);
          if (!object.ok) return object;
          // A thing held to another, or holding one, is not handed over; told only of one here.
          const tied = within(before, object.objectId) && tieAcross(before, object.objectId);
          if (tied) return holdRefusal(before, tied);
          // A thing borne with another or held for one stays in those hands until they let go.
          if (inHelp(helping, object.objectId)) return sharedGift;
          const to = recipient.member.guestId;
          // What cannot be given is refused now; what can waits for the other's yes.
          const offered = handOver(guestId, to, object.objectId, {
            state,
            possessions,
            senses,
            helping,
            spaceId,
            book,
          });
          if (!offered.ok) return offered;
          action = {
            kind,
            objectId: input.objectId,
            characterId: input.characterId,
          };
          helping = {
            ...helping,
            asks: [
              ...helping.asks.filter((ask) => ask.by !== guestId),
              { by: guestId, to, help: "give", objectId: object.objectId, at: turns.length },
            ],
          };
          event = { kind: "asked" };
          deed = {
            kind: "together",
            text: `offered ${THING_MARK} to ${recipient.person.name}`,
            objectId: object.objectId,
            told: [
              {
                id: recipient.person.id,
                text: `offers you ${THING_MARK}. You can accept or decline`,
              },
            ],
          };
          break;
        }
        case "say":
          // Who is in the game now, not whether anyone ever joined: the last one left speaks to no one.
          if (turns[viewing ?? turns.length - 1]!.places.size <= 1)
            return {
              ok: false,
              code: "policy-denied",
              reason: "Nothing here listens or moves on its own.",
            } as const;
          action = { kind, text: input.text };
          event = { kind: "said" };
          deed = { kind: "say", text: input.text };
          break;
        case "whisper": {
          const recipient = addressee(input.personId, spaceId);
          if (!recipient.ok) return recipient;
          action = { kind, personId: input.personId, text: input.text };
          event = { kind: "whispered" };
          deed = {
            kind: "whisper",
            text: input.text,
            recipient: recipient.person,
          };
          break;
        }
        case "show":
        case "pass": {
          if (!holdings || !hand.includes(input.pieceId)) return notHeld;
          const recipient = addressee(input.personId, spaceId);
          if (!recipient.ok) return recipient;
          action = { kind, pieceId: input.pieceId, personId: input.personId };
          event = { kind: kind === "show" ? "showed" : "passed" };
          if (kind === "pass")
            holdings = movePiece(holdings, guestId, input.pieceId, recipient.member.guestId);
          deed = {
            kind,
            piece: pieceReading(holdingRules!, input.pieceId),
            recipient: recipient.person,
          };
          break;
        }
        case "bring": {
          const { item, media: passed } = input;
          const objectId = broughtObjectId(item);
          if (!passed || table.withdrawn.has(objectId))
            return {
              ok: false,
              code: "absent",
              reason: "You have no photo or recording that passed the desk with that id.",
            } as const;
          if (state.entities.some((entity) => entity.objectId === objectId))
            return {
              ok: false,
              code: "unavailable",
              reason: "That is already in the world.",
            } as const;
          if (bringingRule(policy.bringing, passed.kind) === undefined)
            return {
              ok: false,
              code: "policy-denied",
              reason: "This world doesn't take this kind of file.",
            } as const;
          const room = policy.spaceDefinitions.find(({ id }) => id === spaceId);
          const frame = state.spatialFrames.find(({ frameId }) => frameId === room?.frame.frameId);
          if (!frame)
            return {
              ok: false,
              code: "unavailable",
              reason: "Nothing can be brought here.",
            } as const;
          admit({ objectId, mediaId: item, mediaKind: passed.kind });
          state = createWorldState({
            ...state,
            entities: [
              ...state.entities,
              {
                objectId,
                spaceId,
                archetypeId: BROUGHT_ARCHETYPES[passed.kind],
                pose: {
                  frameId: frame.frameId,
                  frameVersion: frame.version,
                  coordinates: frame.origin,
                },
                containment: { kind: "object", capacity: 1 },
              },
            ],
            revision: state.revision + 1n,
          });
          possessions = [...possessions, { objectId, holder: { kind: "persona", personaId } }];
          action = { kind, item };
          event = {
            kind: "brought",
            objectId,
            mediaId: item,
            mediaKind: passed.kind,
            wordsSha256: passed.wordsSha256,
            personaId: guestId,
            spaceId,
          };
          deed = { kind: "brought", objectId };
          break;
        }
        case "play":
          if ("objectId" in input) {
            const shown = decideVisitorMedia(policy, before, visitor, input.objectId);
            if (!shown.ok) return shown;
            const { objectId, kind: medium, mediaId } = shown.media;
            const brought = mediaId === undefined ? {} : { mediaId };
            // The author's own words are in the pack, so the game keeps only the thing's id.
            const own = mediaId === undefined && authoredMedia(policy.entities, objectId);
            action = { kind, objectId: input.objectId };
            event = { kind: "played", objectId, medium, ...brought };
            media = { objectId: input.objectId, medium, ...brought, ...own };
            deed = { kind: "media", objectId, medium, ...brought };
            break;
          }
          if (!holdings || !hand.includes(input.pieceId)) return notHeld;
          action = { kind, pieceId: input.pieceId };
          event = { kind: "played", pieceId: input.pieceId };
          holdings = movePiece(holdings, guestId, input.pieceId);
          deed = { kind, piece: pieceReading(holdingRules!, input.pieceId) };
          break;
        case "talk": {
          const here = characterHere(input.characterId, spaceId);
          if (!here.ok) return here;
          const { character } = here;
          const { topic } = input;
          if (
            topic !== undefined &&
            (typeof topic !== "string" || topic.length > CHARACTER_TEXT_LIMIT)
          )
            return {
              ok: false,
              code: "invalid-action",
              reason: `A topic is at most ${CHARACTER_TEXT_LIMIT} characters.`,
            } as const;
          const offered = actsOffered(character, spaceId, state, senses);
          let reply =
            input.reply === undefined
              ? characterReply(character, input.answer, offered, (other) =>
                  called(entityOf(other)!),
                )
              : journaledReply(input.reply);
          if (input.reply === undefined && reply?.source === "model") {
            // What a model answered from brought media is known by that, never by its words.
            const { recalled } = memories(character);
            if (recalled.length) reply = { ...reply, recalled };
          }
          // A journaled act must be one the rules offer now, and a fetch must bring whom they name.
          if (
            !reply ||
            (reply.act !== undefined && !offered.acts.includes(reply.act)) ||
            (reply.act === "fetch" && reply.fetched !== offered.fetch)
          )
            return {
              ok: false,
              code: "invalid-action",
              reason: "That reply is not a character's answer.",
            } as const;
          action = {
            kind,
            characterId: character.id,
            ...(topic !== undefined && { topic }),
            reply,
          };
          event = { kind: "talked", characterId: character.id };
          speech = [{ speaker: inhabitant(character.id), text: reply.text }];
          deed = {
            kind: "talk",
            ...(topic !== undefined && { topic }),
            reply: reply.text,
            character: speech[0]!.speaker,
            ...(reply.act === "warn" && { warned: true }),
          };
          break;
        }
        case "shove":
        case "hush": {
          const here = characterHere(input.characterId, spaceId);
          if (!here.ok) return here;
          const { character } = here;
          action = { kind, characterId: character.id };
          event = { kind: kind === "shove" ? "shoved" : "hushed", characterId: character.id };
          deed = { kind, character: inhabitant(character.id) };
          if (kind === "hush") {
            const who = capitalized(called(entityOf(character.id)!));
            const mind = word().state.minds.get(character.id)!;
            speech = [
              {
                speaker: inhabitant(character.id),
                text: hushAgreed(mind, character.id, self.id)
                  ? `${who} nods: they will keep it to themselves.`
                  : `${who} will not promise that.`,
              },
            ];
          }
          break;
        }
        case "unfasten":
        case "fasten": {
          action = {
            kind,
            target: input.target,
            ...(input.word !== undefined && { word: input.word }),
          };
          const held = holdOf(before, input.target);
          if (!held.ok) return held;
          const { hold } = held;
          const result = changeFastening(hold, kind, {
            carries: (id) => carries(before, id),
            liesHere: (id) => liesHere(before, id),
            ...(input.word !== undefined && { word: input.word }),
          });
          if (!result.ok) {
            switch (result.code) {
              case "not-fastened":
                return unchanged(result.code, "Nothing fastens that.");
              case "broken":
                return unchanged(
                  result.code,
                  `${conditionWords(hold.fastening!, "broken", hold.subject)} It no longer fastens.`,
                );
              case "fastening-unchanged":
                return unchanged(
                  result.code,
                  kind === "unfasten"
                    ? `${capitalized(hold.subject)} is not fastened.`
                    : `${capitalized(hold.subject)} is already fastened.`,
                );
              case "apart":
                return unchanged(
                  result.code,
                  `${capitalized(hold.subject)} must lie here beside ${hold.to} to be fastened to it.`,
                );
              case "fastened":
                return holdRefusal(before, { ...hold, condition: "fastened" }, input.word);
            }
          }
          latches = { ...latches, [result.fasteningId]: result.condition };
          event = {
            kind: "fastening",
            change: kind === "unfasten" ? "unfastened" : "fastened",
            fasteningId: result.fasteningId,
          };
          deed = { kind, subject: hold.subject };
          break;
        }
        case "force": {
          action = {
            kind,
            target: input.target,
            ...(input.toolId !== undefined && { toolId: input.toolId }),
          };
          const held = holdOf(before, input.target);
          if (!held.ok) return held;
          const { hold } = held;
          let prying = false;
          if (input.toolId !== undefined) {
            const tool = resolve(input.toolId);
            if (!tool.ok) return tool;
            if (!carries(before, tool.objectId))
              return unchanged("not-held", "You are not carrying that.");
            prying = entityOf(tool.objectId)?.toolUses?.includes("pry") === true;
          }
          const result = forceFastening(hold, liveFacts(before.book), prying);
          if (!result.ok) {
            if (result.code === "sealed")
              return unchanged(
                result.code,
                `${capitalized(hold.subject)} will not give to force: nothing but its own key opens it.`,
              );
            if (result.code === "not-fastened")
              return unchanged(result.code, `Nothing holds ${hold.subject} shut.`);
            return holdRefusal(before, hold);
          }
          if (result.fasteningId !== undefined)
            latches = { ...latches, [result.fasteningId]: "broken" };
          if (result.displaced.length)
            braces = activeBraces(before).filter((brace) => !result.displaced.includes(brace));
          event = {
            kind: "fastening",
            change: "forced",
            ...(result.fasteningId !== undefined && { fasteningId: result.fasteningId }),
          };
          deed = { kind, subject: hold.subject };
          break;
        }
        case "brace": {
          action = { kind, objectId: input.objectId, exit: input.exit };
          const way = exitHere(before, input.exit);
          if (way === "dark") return tooDark;
          if (!way) return unchanged("unknown-exit", `There is no way ${input.exit} here.`);
          const target = resolve(input.objectId);
          if (!target.ok) return target;
          const { objectId } = target;
          if (!carries(before, objectId))
            return unchanged("not-held", "You can set only something you carry against a door.");
          const result = decideVisitorMobility(policy, before, visitor, { kind: "drop", objectId });
          if (!result.ok) return result;
          ({ state, possessions } = result);
          braces = [
            ...activeBraces(before),
            { objectId, spaceId: before.spaceId, exit: input.exit },
          ];
          event = { kind: "fastening", change: "braced" };
          deed = { kind, objectId, exit: input.exit };
          break;
        }
        case "teach": {
          const rule = knowHow.find(({ id }) => id === input.knowHow);
          if (!rule || !knows(own, rule.id))
            return {
              ok: false,
              code: "not-known",
              reason: "You do not know that, so you cannot teach it.",
            } as const;
          const character = characters.find(({ id }) => id === input.to);
          let holder: string;
          if (character) {
            if (standsAt(character) !== spaceId) return notHere(character.id);
            holder = holderOf({ characterId: character.id });
          } else {
            const recipient = addressee(input.to, spaceId);
            if (!recipient.ok) return recipient;
            holder = holderOf({ guestId: recipient.member.guestId });
          }
          if (knows(holder, rule.id))
            return { ok: false, code: "already-known", reason: "They already know that." } as const;
          learned = {
            holder,
            record: { id: rule.id, name: rule.name, cause: { kind: "taught", by: self.id } },
          };
          action = { kind, knowHow: rule.id, to: input.to };
          event = { kind: "taught", knowHow: rule.id };
          break;
        }
        case "learn": {
          const character = characters.find(({ id }) => id === input.from);
          if (!character) return unknownCharacter;
          if (standsAt(character) !== spaceId) return notHere(character.id);
          const rule = knowHow.find(({ id }) => id === input.knowHow);
          if (!rule || !knows(holderOf({ characterId: character.id }), rule.id))
            return {
              ok: false,
              code: "not-known",
              reason: `${capitalized(called(entityOf(character.id)!))} does not know that.`,
            } as const;
          if (knows(own, rule.id))
            return { ok: false, code: "already-known", reason: "You already know that." } as const;
          learned = {
            holder: own,
            record: { id: rule.id, name: rule.name, cause: { kind: "taught", by: character.id } },
          };
          action = { kind, knowHow: rule.id, from: character.id };
          event = { kind: "learned", knowHow: rule.id };
          break;
        }
        case "read": {
          const thing = resolve(input.objectId);
          if (!thing.ok) return thing;
          // Only a thing in reach is read: one here, or one the reader holds.
          if (!visitorInView(policy, before, visitor, spaceId)?.has(thing.objectId))
            return {
              ok: false,
              code: "unknown-target",
              reason: "Try listening or feeling around here.",
            } as const;
          const taught = knowHow.filter(({ readIn }) => readIn?.includes(thing.objectId));
          if (!taught.length)
            return {
              ok: false,
              code: "nothing-to-read",
              reason: "There is nothing to learn from reading that.",
            } as const;
          if (visitorDark(policy, spaceId, state, senses))
            return { ok: false, code: "dark", reason: "It is too dark to read." } as const;
          const rule = taught.find(({ id }) => !knows(own, id));
          if (!rule)
            return {
              ok: false,
              code: "already-known",
              reason: "You already know what that teaches.",
            } as const;
          learned = {
            holder: own,
            record: {
              id: rule.id,
              name: rule.name,
              cause: { kind: "read", thing: publicId(thing.objectId) },
            },
          };
          action = { kind, objectId: input.objectId };
          event = { kind: "read", knowHow: rule.id };
          break;
        }
        case "rest":
          if (!tiredness)
            return { ok: false, code: "policy-denied", reason: "Nothing here tires you." } as const;
          if (!level)
            return { ok: false, code: "not-tired", reason: "You are not tired." } as const;
          action = { kind };
          event = { kind: "rested" };
          break;
        case "deposit":
          return {
            ok: false,
            code: "policy-denied",
            reason: "Nothing here takes deposits.",
          } as const;
        case "refill":
          return {
            ok: false,
            code: "policy-denied",
            reason: "Nothing here is refilled.",
          } as const;
        case "recall": {
          if (!together())
            return {
              ok: false,
              code: "policy-denied",
              reason: "Nothing here listens or moves on its own.",
            } as const;
          if (spaceId !== firstPlace) {
            const entry = policy.spaces.find(({ id }) => id === firstPlace)!;
            return {
              ok: false,
              code: "not-at-entry",
              reason: `You can call things back only at ${reading(entry)}.`,
            } as const;
          }
          action = { kind, objectId: input.objectId };
          const wanted = String(input.objectId).trim().toLowerCase();
          const holders = new Map(members.map((member) => [member.personaId, member.guestId]));
          // A hidden thing this visitor has not found is never called back, so a recall tells
          // them nothing of it.
          const known = (objectId: string) =>
            !entityOf(objectId)?.discoverBy ||
            before.senses.discoveries.some(
              (found) => found.personaId === personaId && found.objectId === objectId,
            );
          const heldBy = new Map<string, WorldPersonaId>();
          for (const { objectId, holder } of possessions)
            if (holder.kind === "persona") heldBy.set(objectId, holder.personaId);
          // A thing lies loose when neither it nor any container around it is held.
          const loose = (objectId: string) => {
            const seen = new Set<string>();
            for (
              let at = state.entities.find((entity) => entity.objectId === objectId);
              at && !seen.has(at.objectId);
              at = state.entities.find(({ objectId: id }) => id === at!.containment?.containerId)
            ) {
              if (heldBy.has(at.objectId)) return false;
              seen.add(at.objectId);
            }
            return seen.size > 0;
          };
          // Things another present visitor holds, and loose things last carried by one who left.
          const callable = [
            ...[...heldBy].filter(([, holder]) => holder !== personaId && holders.has(holder)),
            ...[...(before.carried ?? [])].filter(
              ([objectId, carrier]) => !holders.has(carrier) && loose(objectId),
            ),
          ].filter(([objectId]) => known(objectId));
          // An exact pack id wins over a name, whichever was taken first.
          const pick = (among: readonly (readonly [string, WorldPersonaId])[]) =>
            among.find(([objectId]) => objectId === input.objectId) ??
            among.find(([objectId]) => {
              const item = entityOf(objectId);
              return item !== undefined && item.name.trim().toLowerCase() === wanted;
            });
          // A game saved before a recall kept unfound hidden things back replays its recalls of
          // a present visitor's things as they were accepted then.
          const called =
            pick(callable) ??
            (replaying
              ? pick(
                  [...heldBy].filter(([, holder]) => holder !== personaId && holders.has(holder)),
                )
              : undefined);
          if (!called) return { ok: false, ...refuse("not-held") } as const;
          const [objectId, from] = called;
          // A thing borne together or held for another stays in their hands until they let go.
          if (inHelp(helping, objectId))
            return {
              ok: false,
              code: "unavailable",
              reason: "That is in someone's hands with another. It cannot be called back now.",
            } as const;
          possessions = possessions.filter((possession) => possession.objectId !== objectId);
          const returned = recalled(state, possessions, objectId, book);
          if (!returned)
            return {
              ok: false,
              code: "unavailable",
              reason: "That cannot be called back now.",
            } as const;
          state = returned;
          event = { kind: "recalled", objectId, from: holders.get(from) ?? from };
          break;
        }
        case "wait": {
          // Waiting passes a turn only where rain, sun, standing water or fire move things.
          event = { kind: "waited" };
          const step =
            elementsOf &&
            before.elements &&
            stepElements(elementsOf, before.elements, elementWorld());
          if (
            !step?.ok ||
            bytesEqual(canonicalBytes(step.elements), canonicalBytes(before.elements!))
          )
            return {
              ok: false,
              code: "policy-denied",
              reason: "Nothing here listens or moves on its own.",
            } as const;
          action = { kind };
          break;
        }
        case "pour": {
          const made = elementAct(input);
          if (!made.ok) return made;
          ({ action, event, element } = made);
          break;
        }
        case "referee": {
          const menu = refereeMenu(input);
          if (!menu.ok) return { ...menu.refusal, ok: false } as const;
          const given = input.ruling;
          if (!given)
            return {
              ok: false,
              code: "referee-off",
              reason: refereeRefusals["referee-off"],
            } as const;
          if ("refused" in given)
            return {
              ok: false,
              code: given.refused,
              reason: refereeRefusals[given.refused],
            } as const;
          const offer = menu.request.offers.find((choice) =>
            choice.kind === "mark"
              ? given.kind === "mark" &&
                given.grade === choice.grade &&
                given.toolId === choice.toolId &&
                given.targetId === choice.targetId
              : choice.kind === "found" && given.kind === "found" && given.thing === choice.thing,
          );
          if (given.kind !== "none" && !offer)
            return {
              ok: false,
              code: "referee-unavailable",
              reason: refereeRefusals["referee-unavailable"],
            } as const;
          const selected =
            offer?.kind === "mark" && offer.toolId !== undefined
              ? { toolId: offer.toolId, targetId: offer.targetId! }
              : undefined;
          const proposal: RefereeProposal =
            given.kind === "mark"
              ? { kind: "mark", grade: given.grade, ...selected }
              : given.kind === "found"
                ? { kind: "found", thing: given.thing }
                : { kind: "none" };
          action = {
            kind,
            action: input.action,
            ...(input.toolId !== undefined && { toolId: input.toolId }),
            ...(input.targetId !== undefined && { targetId: input.targetId }),
            ruling: proposal,
          };
          event = { kind: "referee" };
          ruling = { changed: false, reason: noEffect };
          if (proposal.kind === "mark") {
            const eventId = decodeOpaqueId(String(journal.length + 1), "EventId");
            const result = decideVisitorReferee(
              policy,
              before,
              visitor,
              menu.pairs.get(offer!)!,
              eventId,
              { kind: "mark", grade: proposal.grade },
            );
            if (result.changed) {
              state = result.state;
              const damage = usedOn(menu.pairs.get(offer!)!.targetId, before.state);
              if (damage) return damage;
              ruling = {
                changed: true,
                reason: "The tool left a mark on the target.",
                mark: proposal.grade,
                ...selected,
              };
            } else ruling = { changed: false, reason: result.reason };
          } else if (proposal.kind === "found") {
            const result = decideVisitorRefereeFound(policy, before, visitor, proposal)!;
            if (result.changed) {
              senses = replayVisitorSense(senses, result.fact);
              facts = [result.fact];
              found = [result.found];
              ruling = {
                changed: true,
                reason: `You discovered ${result.found.name}.`,
              };
            } else ruling = { changed: false, reason: result.reason };
          }
          break;
        }
        case "lift":
        case "hold":
        case "leg-up":
        case "steady": {
          // Held to a thing, not by a person: a light to wax, say.
          if ("targetId" in input) {
            const made = elementAct(input);
            if (!made.ok) return made;
            ({ action, event, element } = made);
            break;
          }
          const asking = input as Extract<GameAction, { kind: HelpKind; personId: string }>;
          const target = helperAt(asking.personId, spaceId);
          if (!target.ok) return target;
          // A character refuses for its own reason before it looks at what is asked.
          const declines = target.character?.declines;
          if (declines?.help.includes(asking.kind))
            return {
              ok: false,
              code: "declined",
              reason: `${capitalized(nameOf(target.person))} will not: ${declines.line}`,
            } as const;
          let operand: { readonly objectId?: ObjectId; readonly exit?: string };
          if ("objectId" in asking) {
            const object = resolve(asking.objectId);
            if (!object.ok) return object;
            operand = { objectId: object.objectId };
            action = { kind: asking.kind, objectId: asking.objectId, personId: asking.personId };
          } else {
            operand = { exit: asking.exit };
            action = { kind: asking.kind, exit: asking.exit, personId: asking.personId };
            // A way is asked about only as a move would find it: in the dark, unlit and unknown,
            // it is too dark, before anything about the way or what holds it is told.
            const way = exitHere(before, asking.exit);
            if (way === "dark") return tooDark;
            if (!way) return unchanged("no-exit", "There is no such exit here.");
          }
          // Others read the thing as they know it ([feed](private-game-feed.ts)).
          const words = askWords(input.kind, operand.objectId, operand.exit, () => THING_MARK);
          const about = operand.objectId === undefined ? {} : { objectId: operand.objectId };
          const watched = input.kind === "lift" && guardedHere(operand.objectId!, before);
          if (watched) return watched;
          const fast = heldFast(before, input.kind, operand);
          if (fast) return holdRefusal(before, fast);
          const name = nameOf(target.person);
          const at = { state, possessions, senses, helping, spaceId, book };
          if (target.character) {
            // A character answers at once: its body's refusal, or its help.
            const done = assist(input.kind, guestId, target.helper, operand, at);
            if (!done.ok) return done;
            ({ state, possessions, senses, helping } = done);
            if ("moved" in done) {
              spaceId = done.moved;
              event = { kind: "moved", spaceId };
              deed = { kind: "move" };
            } else {
              event = { kind: "asked" };
              deed = {
                kind: "together",
                text: `asked ${name} ${words}, and was helped`,
                ...about,
              };
            }
            break;
          }
          // Another visitor only hears the ask: nothing touches them until they accept.
          const tried = assist(input.kind, guestId, target.helper, operand, at);
          if (!tried.ok) return tried;
          const to = (target.helper as { readonly guestId: string }).guestId;
          helping = {
            ...helping,
            asks: [
              ...helping.asks.filter((ask) => ask.by !== guestId),
              { by: guestId, to, help: input.kind, ...operand, at: turns.length },
            ],
          };
          event = { kind: "asked" };
          deed = {
            kind: "together",
            text: `asked ${name} ${words}`,
            ...about,
            told: [
              {
                id: target.person.id,
                text: `asks you ${words}. You can accept or decline`,
              },
            ],
          };
          break;
        }
        case "accept":
        case "decline": {
          const asker = addressee(input.personId, spaceId);
          if (!asker.ok) return asker;
          const ask = helping.asks.find(
            (ask) => ask.by === asker.member.guestId && ask.to === guestId,
          );
          if (!ask)
            return {
              ok: false,
              code: "not-asked",
              reason: `${asker.person.name} has not asked you for anything.`,
            } as const;
          if (input.kind === "accept") {
            // A yes binds to the ask as it was put: a changed ask waits for its own answer. A thing
            // is named by the answerer's handle for it, or not at all when they never found it.
            // One they never found is named by the ask's own handle, which no later ask shares.
            const handle = ask.objectId && (known(ask.objectId).id ?? askHandle(ask));
            if (
              input.help !== ask.help ||
              input.exit !== ask.exit ||
              (ask.objectId
                ? input.objectId !== handle &&
                  (input.objectId !== ask.objectId || known(ask.objectId).id === undefined)
                : input.objectId !== undefined)
            )
              return {
                ok: false,
                code: "not-asked",
                reason: `${asker.person.name} asks you ${askWords(ask.help, ask.objectId, ask.exit, (id) => known(id).name)} now. You could answer that.`,
              } as const;
            action = {
              kind: input.kind,
              personId: input.personId,
              help: input.help,
              ...(input.objectId !== undefined && { objectId: input.objectId }),
              ...(input.exit !== undefined && { exit: input.exit }),
            };
          } else action = { kind: input.kind, personId: input.personId };
          helping = { ...helping, asks: helping.asks.filter((each) => each !== ask) };
          event = { kind: "answered" };
          const yes = input.kind === "accept";
          deed = {
            kind: "together",
            text: `said ${yes ? "yes" : "no"} to ${asker.person.name}`,
            told: [{ id: asker.person.id, text: `said ${yes ? "yes" : "no"} to your ask` }],
          };
          if (!yes) break;
          if (ask.help === "give") {
            // Everything is decided again at the yes: what holds it, the giver's hold, the rule, the
            // body.
            const tied = within(before, ask.objectId!) && tieAcross(before, ask.objectId!);
            if (tied) return holdRefusal(before, tied);
            if (inHelp(helping, ask.objectId!)) return sharedGift;
            const taken = handOver(ask.by, guestId, ask.objectId!, {
              state,
              possessions,
              senses,
              helping,
              spaceId,
              book,
            });
            if (!taken.ok)
              return {
                ...taken,
                reason: unseen(
                  `You cannot take it from ${asker.person.name} now.`,
                  ask.objectId!,
                  taken.reason,
                ),
              } as const;
            ({ state, possessions } = taken);
            // What is put in their hands they find by taking it in the light, so they can set it
            // down again; in the dark they hold it unfound, as anything handed over there.
            if (
              known(ask.objectId!).id === undefined &&
              !visitorDark(policy, spaceId, state, senses)
            ) {
              const fact = { kind: "discovered", personaId, objectId: ask.objectId! } as const;
              senses = replayVisitorSense(senses, fact);
              facts = [...facts, fact];
            }
            event = { kind: "received", objectId: ask.objectId!, from: asker.person.id };
            deed = {
              kind: "together",
              text: `said yes to ${asker.person.name}, and took ${THING_MARK}`,
              objectId: ask.objectId!,
              told: [{ id: asker.person.id, text: `said yes, and took ${THING_MARK} from you` }],
            };
            break;
          }
          // The one who helps must find the way as a move would, at the yes too.
          if (ask.exit !== undefined) {
            const way = exitHere(before, ask.exit);
            if (way === "dark") return tooDark;
            if (!way) return unchanged("no-exit", "There is no such exit here.");
          }
          const watched = ask.help === "lift" && guardedHere(ask.objectId!, before);
          if (watched) return watched;
          const fast = heldFast(before, ask.help as HelpKind, ask);
          if (fast) return holdRefusal(before, fast);
          const done = assist(ask.help as HelpKind, ask.by, { guestId }, ask, {
            state,
            possessions,
            senses,
            helping,
            spaceId,
            book,
          });
          if (!done.ok)
            return {
              ...done,
              reason: unseen(
                `You cannot help ${asker.person.name} now.`,
                ask.objectId,
                done.reason,
              ),
            } as const;
          ({ state, possessions, senses, helping } = done);
          if ("moved" in done) {
            moves.set(ask.by, done.moved);
            deed = {
              ...deed,
              alongside: {
                person: asker.person,
                from: spaceId,
                to: done.moved,
                text: `gave you a leg up ${ask.exit}`,
              },
            };
          }
          break;
        }
        case "let-go": {
          action = { kind };
          const told: { id: string; text: string; objectId?: string }[] = [];
          // `THING_MARK` names `objectId` as each one told knows it.
          const tell = (helper: Helper, text: string, objectId?: string) => {
            if ("guestId" in helper)
              told.push({ id: personFor(helper).id, text, ...(objectId && { objectId }) });
          };
          const withdrawn = helping.asks.find((ask) => ask.by === guestId);
          // What is still in force once this visitor lets go: the hands others keep on ways.
          const rest = withoutGuest(helping, guestId);
          if (withdrawn) tell({ guestId: withdrawn.to }, "took back the ask");
          for (const lift of helping.lifts) {
            const other =
              lift.holder === guestId
                ? lift.partner
                : isGuest(lift.partner, guestId)
                  ? { guestId: lift.holder }
                  : undefined;
            if (!other) continue;
            // Letting go always sets the thing down, wherever they stand.
            possessions = possessions.filter(({ objectId }) => objectId !== lift.objectId);
            tell(other, `let go of ${THING_MARK}, and it is set down`, lift.objectId);
          }
          for (const hold of helping.holds) {
            const mine = isGuest(hold.by, guestId);
            if (!mine && hold.for !== guestId) continue;
            const thing = THING_MARK;
            const owner = decodeOpaqueId(hold.for, "WorldPersonaId");
            const where =
              "guestId" in hold.by
                ? turnPlaces().get(hold.by.guestId)
                : word().state.places.get(hold.by.characterId);
            const back =
              where === turnPlaces().get(hold.for) &&
              (!policy.carrying ||
                carriedLoad(
                  carrierOf(book),
                  state,
                  freeHands(
                    bodyOf(policy, VISITOR_BODY_KIND),
                    steadying(rest, { guestId: hold.for }),
                  ),
                  [...visitorInventory(possessions, owner), hold.objectId],
                  sharedOf(rest, hold.for),
                ).band !== "too-much");
            possessions = possessions.flatMap((held) =>
              held.objectId !== hold.objectId
                ? [held]
                : back
                  ? [
                      {
                        objectId: held.objectId,
                        holder: { kind: "persona" as const, personaId: owner },
                      },
                    ]
                  : [],
            );
            if (mine)
              tell(
                { guestId: hold.for },
                back ? GAVE_BACK : `let go of ${thing}, and it is set down`,
                hold.objectId,
              );
            else
              tell(
                hold.by,
                back ? `took ${thing} back` : `let go of ${thing}, and it is set down`,
                hold.objectId,
              );
          }
          for (const steady of helping.steadies) {
            if (isGuest(steady.by, guestId))
              tell({ guestId: steady.for }, `stopped steadying the way ${steady.exit}`);
            else if (steady.for === guestId)
              tell(steady.by, `no longer needs the way ${steady.exit} steadied`);
          }
          const asksOfMe = helping.asks.filter((ask) => ask.to === guestId);
          if (
            !withdrawn &&
            rest.lifts.length === helping.lifts.length &&
            rest.holds.length === helping.holds.length &&
            rest.steadies.length === helping.steadies.length
          )
            return {
              ok: false,
              code: "not-together",
              reason: "You are not doing anything with anyone.",
            } as const;
          helping = { ...rest, asks: [...rest.asks, ...asksOfMe] };
          event = { kind: "let-go" };
          deed = { kind: "together", text: "let go", told };
          break;
        }
        default:
          throw new Error("Unknown game action");
      }
      // A part this act took away, broken, used up or taken up, may leave others unheld.
      const removed = ordered.find(
        ({ id }) => stands(before, id) && !stands({ book, state, possessions }, id),
      );
      let falls: Collapse["falls"] = [];
      if (removed) {
        const down = collapse(
          { book, state, possessions },
          [{ id: removed.id, by: guestId }],
          kind,
        );
        ({ book, state, possessions, falls } = down);
        changed.push(...down.struck);
      }
      // They could tell what their act brings down if they can see the part it takes away.
      const seen = removed && visitorInView(policy, before, { personaId }, before.spaceId);
      // In a shared game, bringing down or striking a part another visitor claimed needs their
      // yes, as damaging it does. Without it the act is refused: in plain words if the visitor
      // could tell and can see that part, else only that it cannot be done.
      const unasked = (
        things: readonly string[],
        gone: string,
        seen?: ReadonlyMap<string, unknown>,
      ) => {
        const thing = things.find((id) => id !== gone && spared(before.book, id, guestId));
        return (
          thing !== undefined &&
          ({
            ok: false,
            code: "not-yours",
            reason:
              seen?.has(gone) && seen.has(thing)
                ? `That would bring down ${theThing(thing)}, which is ${journaledPerson(before.book.claims.get(thing)!).name}'s; they have not let you.`
                : "That can't be done.",
          } as const)
        );
      };
      if (removed) {
        const made = book.changes.slice(before.book.changes.length).map(({ thing }) => thing);
        const refusal = unasked(made, removed.id, seen);
        if (refusal) return refusal;
      }
      // A part on fire will burn away, so an act that leaves another's claimed part held up by
      // nothing else brings it down too, and needs their yes just the same. It is named only to a
      // visitor who can see the fire that shows it would come down.
      const { things: burning = {} } = before.elements ?? {};
      const alight = ordered.flatMap(({ id }) =>
        elementsOf &&
        burning[id]?.heat === "burning" &&
        !elementsOf.sealed.heat.has(id) &&
        !elementsOf.unburnable.has(id)
          ? [id]
          : [],
      );
      const inSight = (ids: readonly string[]) => ids.filter((id) => seen?.has(id));
      if (removed && alight.length && together()) {
        const after = { book, state, possessions };
        const doomed = downWithout(before, alight);
        const newly = downWithout(after, alight).filter((id) => !doomed.includes(id));
        const told = downWithout(after, inSight(alight)).filter((id) => newly.includes(id));
        const refusal = unasked(told, removed.id, seen) || unasked(newly, removed.id);
        if (refusal) return refusal;
      }
      // A tie with an end this act took from the world, broken into pieces or used up, holds
      // nothing any more: it is broken, so what was at its other end is free.
      const breakTies = () => {
        const present = new Set(state.entities.map(({ objectId }) => objectId as string));
        const had = new Set(before.state.entities.map(({ objectId }) => objectId as string));
        for (const tie of ties)
          if (
            conditionOf(latches ? { latches } : {}, tie) === "fastened" &&
            [tie.on.entityId, tie.to].some((id) => had.has(id) && !present.has(id))
          )
            latches = { ...latches, [tie.id]: "broken" };
      };
      breakTies();
      // The pack's needs read only the acting visitor's own pieces, and are told only to them.
      const need =
        before.holdings &&
        holdingRules?.needs?.find(
          (rule) => matches(rule.when, event) && !hand.includes(rule.piece),
        );
      if (need) return { ok: false, code: "needs-piece", reason: need.refusal } as const;
      let elements = before.elements;
      let matter: readonly ElementChange[] = [];
      if (elementsOf && elements) {
        const step = stepElements(elementsOf, elements, elementWorld(), element);
        if (!step.ok) {
          if (step.code !== "upholds") return elementRefusal(step.code, element!);
          // A flame held to a part whose loss would bring down another's claimed part.
          const { targetId } = element as Extract<ElementAct, { kind: "hold" }>;
          const { things } = elements;
          const alight = Object.keys(things).filter((id) => things[id]!.heat === "burning");
          const down = downWithout({ book, state, possessions }, [...alight, targetId]);
          const view = visitorInView(policy, before, { personaId }, before.spaceId);
          return unasked(down, targetId, view) || elementRefusal("no-effect", element!);
        }
        ({ elements, changes: matter } = step);
        const settled = { book, state, possessions };
        const stood = ordered.filter(({ id }) => stands(settled, id));
        for (const thing of step.burned) {
          ({ book, state, possessions } = burnAway({ book, state, possessions }, thing, kind));
          for (const tie of ties)
            if (
              conditionOf(latches ? { latches } : {}, tie) === "fastened" &&
              [tie.on.entityId, tie.to].includes(thing.objectId)
            )
              latches = { ...latches, [tie.id]: "broken" };
          // A light that burned away gives none.
          senses = { ...senses, burning: senses.burning.filter((id) => id !== thing.objectId) };
        }
        if (step.burned.length) validateWorldState(state);
        // A part that burned away holds nothing up: what it carried comes down with this turn.
        const burnt = stood.flatMap(({ id }) => {
          const thing = step.burned.find(({ objectId }) => objectId === id);
          return thing ? [{ id, by: thing.by }] : [];
        });
        if (burnt.length) {
          const since = book;
          const down = collapse({ book, state, possessions }, burnt, kind);
          ({ book, state, possessions } = down);
          if (removed) {
            // What this turn's fire alone would not have brought down is the act's doing too,
            // and the visitor could tell if they can see what burns.
            const ids = step.burned.map(({ objectId }) => objectId);
            const anyway = downWithout(before, ids);
            const told = downWithout(settled, inSight(ids));
            falls = [
              ...falls,
              ...down.falls.filter(({ thing }) => !anyway.includes(thing) && told.includes(thing)),
            ];
          }
          breakTies();
          const broke = breakElements(elementsOf, elements, elementWorld(since));
          elements = broke.elements;
          matter = [...matter, ...broke.changes];
        }
      } else if (element) return elementRefusal("no-effect", element);
      // Before bringing parts down where the visitor, or another beside them, stands, the game
      // warns them once, if they could tell: they can see the part their act takes away.
      if (
        removed &&
        seen?.has(removed.id) &&
        falls.some(({ place }) => place === spaceId) &&
        !heeding(input)
      ) {
        const things = [...new Set(falls.map(({ thing }) => theThing(thing)))];
        const people = [
          "you",
          ...others(spaceId).map((member) => member.name ?? "another visitor"),
        ];
        const list = (words: readonly string[]) =>
          words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words.at(-1)}` : words[0]!;
        return {
          ok: false,
          code: "would-fall",
          reason: `That would bring ${list(things)} down on ${list(people)}. Do it again to go ahead.`,
        } as const;
      }
      return {
        ok: true,
        elements,
        matter,
        before,
        helping,
        moves,
        visitor,
        kind,
        action,
        event,
        deed,
        ruling,
        speech,
        media,
        used,
        facts,
        spaceId,
        state,
        senses,
        possessions,
        found,
        holdings,
        book,
        changed,
        latches,
        braces,
        aboard,
        learned,
      } as const;
    }
    /**
     * A refusal says what another visitor has done since this visitor's last action or arrival:
     * the action is decided at that turn and after each turn since, and the cause is the latest
     * turn where it went from possible to impossible (it stays impossible until now). One already
     * impossible at that turn and never possible since gets the plain refusal.
     */
    function explained(input: GameAction, refusal: Refusal): Refusal {
      if (!together() || lastSeen >= turns.length - 1) return refusal;
      let then: ReturnType<typeof decide> | undefined;
      let culprit: Turn | undefined;
      try {
        let previous: ReturnType<typeof decide> | undefined;
        for (let index = lastSeen; index < turns.length; index++) {
          viewing = index;
          const decided = decide(input);
          if (!decided.ok && previous?.ok) {
            then = previous;
            culprit = turns[index];
          }
          previous = decided;
        }
      } finally {
        viewing = undefined;
      }
      if (!culprit || !then?.ok || culprit.actor === guestId) return refusal;
      const entry = journal[culprit.action - 1]!;
      const who = members.find((member) => member.guestId === culprit.actor)?.name;
      // What happened comes first; the advice for an unknown thing doesn't fit once the cause is known.
      const told = (what: string): Refusal => {
        const news = `Since you last looked, ${who ?? "another visitor"} ${what}.`;
        return {
          ...refusal,
          reason: refusal.code === "unknown-target" ? news : `${news} ${refusal.reason}`,
        };
      };
      // A recall tells a visitor who has not found the hidden thing nothing of it.
      const recalledThing =
        entry.kind === "action" && entry.event.kind === "recalled"
          ? String(entry.event.objectId)
          : undefined;
      if (
        recalledThing !== undefined &&
        entityOf(recalledThing)?.discoverBy &&
        !current().senses.discoveries.some(
          (found) => found.personaId === personaId && found.objectId === recalledThing,
        )
      )
        return refusal;
      if (entry.kind !== "action" || entry.event.kind === "referee")
        return told("changed something here");
      // The things the action needed: its event's, and the tool a use takes.
      const mine = touched(then.event, then.facts);
      if (then.action.kind === "use") {
        const tool = resolverOf(then.before)(then.action.toolId);
        if (tool.ok) mine.add(tool.objectId);
      }
      // A referee action needs the tool and target it names.
      if (then.action.kind === "referee")
        for (const named of [then.action.toolId, then.action.targetId]) {
          const thing = named === undefined ? undefined : resolverOf(then.before)(named);
          if (thing?.ok) mine.add(thing.objectId);
        }
      const id = [...touched(entry.event, entry.facts)].find((id) => mine.has(id));
      // A thing this visitor never found is "something" they are told changed, never its name.
      const item = id === undefined || !found(id) ? undefined : entityOf(id);
      return told(didTo(item, entry.event, entry.facts));
    }
    /** The standing sound changes an act by this visitor, journaled at `cause`, makes each member hear. */
    function hearingsOf(
      cause: number,
      before: Pick<Turn, "state" | "senses">,
      placed: ReadonlyMap<string, SpaceId>,
      state: Turn["state"],
      senses: Turn["senses"],
    ) {
      const listeners = new Map(
        members.map((member) => [member.personaId, placed.get(member.guestId)!]),
      );
      return soundChanges(cause, before, listeners, state, senses);
    }
    /** The standing sound changes an act journaled at `cause` makes each of `listeners` hear. */
    function soundChanges(
      cause: number,
      before: Pick<Turn, "state" | "senses">,
      listeners: ReadonlyMap<WorldPersonaId, SpaceId>,
      state: Turn["state"],
      senses: Turn["senses"],
    ) {
      if (!hasSounds) return [];
      return standingSoundChanges(
        policy,
        decodeOpaqueId(String(cause), "CommandId"),
        listeners,
        new Set(burningSpaces(before.state, before.senses)),
        new Set(burningSpaces(state, senses)),
        { before: before.state, after: state },
      );
    }
    function act(input: GameAction) {
      if (departed) return read(gone());
      const result = decide(input);
      if (!result.ok) {
        // A warning is kept, so that the act repeated goes ahead, on replay too. A try is warned
        // of as its act: the rules decide the act before any claim of how it went.
        const plain = input.kind === "try" ? input.action : input;
        if (result.code === "would-fall")
          journal.push({ kind: "warned", action: plain, ...(together() && { by: guestId }) });
        return read(explained(input, result));
      }
      const { cause, changes } = play(result);
      const { at } = ownJournal(journal, guestId);
      const own = changes.map((change) => ({
        ...change,
        cause: at(change.cause)!,
        position: at(change.position)!,
      }));
      const said = read(undefined, result.found, own, result.ruling, result.speech);
      const answer = result.media ? { ...said, media: result.media } : said;
      if (!("skill" in result)) return remember(cause, answer);
      const { by: _, ...skill } = result.skill;
      const { happens, words } = result.outcome;
      return remember(cause, { ...answer, skill: { ...skill, happens, words } });
    }
    /** Record the decided action's turn, and what the other visitors present take in of it. */
    function play(result: Extract<ReturnType<typeof decide>, { ok: true }>) {
      const {
        before,
        visitor,
        kind,
        action,
        event,
        deed,
        ruling,
        used,
        facts,
        spaceId,
        state,
        senses,
        possessions,
        holdings,
        elements,
        matter,
        helping,
        moves,
        book,
        changed,
        latches,
        braces,
        aboard,
        learned,
      } = result;
      const tried = "skill" in result ? result : undefined;
      // A try that came to nothing did no work, ate nothing and followed no hint.
      const cameToNothing = tried !== undefined && !tried.outcome.happens;
      const by = together() ? { by: guestId } : {};
      const cause = journal.push({
        kind: "action",
        action,
        event,
        ...(ruling && { ruling }),
        ...(tried && { skill: tried.skill }),
        ...(facts.length ? { facts } : {}),
        ...(matter.length ? { matter } : {}),
        ...by,
      });
      const causes: {
        cause: number;
        event: GameFact | CharacterFact | RefereeEvent | RecallEvent | ElementEvent;
        by: string;
      }[] = [{ cause, event, by: guestId }];
      if (tried && event !== tried.fact) causes.push({ cause, event: tried.fact, by: guestId });
      // Another carried along or given a leg up crossed too: each crossing scores for who crossed.
      for (const [other, spaceId] of moves)
        causes.push({ cause, event: { kind: "moved", spaceId }, by: other });
      if (event.kind === "recalled" && members.some((member) => member.guestId === event.from)) {
        const item = entityOf(event.objectId)!;
        const thing = reading(item);
        journal.push({
          kind: "recalled",
          cause,
          for: event.from,
          text: `${thing[0]!.toUpperCase()}${thing.slice(1)} left you: ${name ?? "another visitor"} called it back.`,
        });
      }
      const top = turns[turns.length - 1]!;
      const placed = placedAfter(result);
      let knows = top.knows;
      const learn = (holder: string, record: KnowHowRecord) => {
        knows = new Map(knows).set(holder, [...(knows.get(holder) ?? []), record]);
      };
      if (learned) learn(learned.holder, learned.record);
      let tired = top.tired;
      if (tiredness && !cameToNothing) {
        const level = tired.get(guestId) ?? 0;
        const next = working(action)
          ? Math.min(tiredness.limit, level + 1)
          : action.kind === "rest"
            ? tiredness.warm?.includes(spaceId)
              ? 0
              : level - 1
            : action.kind === "use" && action.use === "consume"
              ? Math.max(0, level - 1)
              : level;
        if (next !== level) {
          const changed = new Map(tired);
          if (next) changed.set(guestId, next);
          else changed.delete(guestId);
          tired = changed;
        }
      }
      const changes: SoundExplanation[] = [];
      const heard: Turn["heard"][number][] = [];
      const echoes: NonNullable<Turn["echoes"]>[number][] = [];
      if (hasSounds) {
        // A character hears a change as a visitor standing in its place would, and only that.
        const listening = new Map(
          characters.map((character) => [
            decodeOpaqueId(character.id, "WorldPersonaId"),
            decodeOpaqueId(standsAt(character)!, "SpaceId"),
          ]),
        );
        for (const hearing of soundChanges(cause, before, listening, state, senses)) {
          const { text: sound } = standingSoundHeard(
            policy,
            hearing.soundId,
            hearing.spaceId,
            state,
          )!;
          echoes.push({
            personaId: hearing.personaId,
            line:
              hearing.kind === "sound-stopped"
                ? `I heard a sound stop: ${sound} ${hearing.text}`
                : `I heard a sound start again: ${sound} ${hearing.text}`,
          });
        }
        for (const hearing of hearingsOf(cause, before, placed, state, senses)) {
          const position = journal.push({ kind: "hearing", cause, hearing });
          const { sound, exit } = standingSoundHeard(
            policy,
            hearing.soundId,
            hearing.spaceId,
            state,
          )!;
          const change = {
            kind: hearing.kind,
            text: hearing.text,
            cause,
            act: kind,
            position,
            sound,
            ...(exit === undefined ? {} : { exit }),
          };
          const listener = members.find((member) => member.personaId === hearing.personaId)!;
          heard.push({ guestId: listener.guestId, change });
          if (listener.guestId === guestId) changes.push(change);
          // A sound change is the actor's doing: its cause is the actor's own hearing of it, or
          // the action when the actor was out of range.
          const own = listener.guestId === guestId;
          const known = causes.find(
            ({ event }, index) =>
              index > 0 &&
              event.kind === hearing.kind &&
              "soundId" in event &&
              event.soundId === hearing.soundId,
          );
          if (known) {
            if (own) known.cause = position;
          } else {
            causes.push({
              cause: own ? position : cause,
              event: { kind: hearing.kind, soundId: hearing.soundId },
              by: guestId,
            });
          }
        }
      }
      const holder = holderOf({ guestId });
      // Doing a thing once works out the know-how it teaches; doing it again adds nothing.
      for (const { id, name, workedOutBy } of knowHow)
        if (
          workedOutBy &&
          causes.some(({ event }) => matches(workedOutBy, event)) &&
          !knows.get(holder)?.some((known) => known.id === id)
        )
          learn(holder, { id, name, cause: { kind: "worked-out", by: publicEvent(workedOutBy) } });
      const earned = [...before.earned];
      for (const { id, when } of points) {
        const match = causes.find(({ event }) => matches(when, event));
        if (match && isGameFact(match.event) && !earned.some((point) => point.id === id)) {
          const credit = together() ? { by: match.by } : {};
          journal.push({ kind: "point", id, cause: match.cause, ...credit });
          earned.push({
            id,
            cause: match.cause,
            event: publicEvent(match.event),
            ...credit,
          });
        }
      }
      const won =
        win &&
        ("points" in win
          ? win.points.every((id) => earned.some((point) => point.id === id))
          : causes.some(({ event }) => matches(win, event)));
      // Compare public operands before the action changes what can be resolved.
      if (earned.length > before.earned.length || (pending && !cameToNothing && followed(pending)))
        progress();
      function followed(step: GameAction) {
        if (action.kind !== step.kind) return false;
        function same(left: string, right: string) {
          if (left === right) return true;
          const a = resolveVisitorTarget(policy, before, visitor, left);
          const b = resolveVisitorTarget(policy, before, visitor, right);
          return a.ok && b.ok && a.objectId === b.objectId;
        }
        switch (step.kind) {
          case "move":
            return action.kind === "move" && action.exit === step.exit;
          case "pickup":
          case "drop":
            return "objectId" in action && same(action.objectId, step.objectId);
          case "put":
            return (
              action.kind === "put" &&
              same(action.objectId, step.objectId) &&
              same(action.containerId, step.containerId)
            );
          case "use":
            return (
              action.kind === "use" &&
              action.use === step.use &&
              same(action.toolId, step.toolId) &&
              same(action.targetId, step.targetId)
            );
          case "light":
          case "extinguish":
            return "target" in action && same(action.target, step.target);
          case "touch":
          case "listen":
            return true;
          default:
            return false;
        }
      }
      const lifts = before.helping?.lifts ?? [];
      const isIn = (list: Helping["lifts"], thing: string) =>
        list.some(({ objectId }) => objectId === thing);
      const up = helping.lifts.find(({ objectId }) => !isIn(lifts, objectId));
      const down =
        kind === "let-go" && lifts.find(({ objectId }) => !isIn(helping.lifts, objectId));
      const borne = up
        ? { objectId: up.objectId, by: up.holder, taken: true }
        : down
          ? { objectId: down.objectId, by: guestId, taken: false }
          : undefined;
      const witnessed = {
        person: self,
        from: before.spaceId,
        to: spaceId,
        deed,
        ...(changed.length && { changed }),
      };
      // An act that changed a thing keeps, with each perception of it, the ids that perception
      // named to its observer then: what they learned of the change is fixed when it happened.
      const made = book.changes
        .slice(before.book.changes.length)
        .filter((change) => !byFire(book.changes, change));
      const revealed = made.flatMap((change) => [
        ...(change.pieces ?? []),
        ...(change.spilled ?? []),
      ]);
      members.forEach((member) => {
        if (member.guestId === guestId) return;
        const observer = {
          personaId: member.personaId,
          spaceId: top.places.get(member.guestId)!,
          id: personOf(member).id,
        };
        const after = { state, senses };
        for (const { perception, named } of witnessNamed(policy, observer, {
          ...witnessed,
          revealed,
          before,
          after,
        }))
          journal.push({
            kind: "perception",
            cause,
            for: member.guestId,
            perception,
            ...(made.length && named && { named }),
          });
      });
      if (elementsOf && elements && before.elements) {
        // A fire's light, smoke and sound reach each visitor whose senses take them, as they begin.
        const then = whereabouts(before);
        const now = whereabouts({ state, possessions });
        for (const member of members) {
          const from = top.places.get(member.guestId)!;
          const to = placed.get(member.guestId)!;
          const cues = (elements: Elements, where: ReadonlyMap<string, Where>, at: string) =>
            fireCues(elementsOf, elements, where, policy.spaces, at, bodySensed);
          const had = new Set(cues(before.elements, then, from).map(({ text }) => text));
          for (const cue of cues(elements, now, to))
            if (!had.has(cue.text))
              journal.push({
                kind: "perception",
                cause,
                for: member.guestId,
                perception: { kind: "fire", ...cue },
              });
        }
      }
      if (won && together()) {
        const text = name === undefined ? "Another visitor won the game." : `${name} won the game.`;
        for (const member of members)
          journal.push({
            kind: "won",
            cause,
            for: member.guestId,
            text: member.guestId === guestId ? "You won the game." : text,
          });
      }
      const helped = settleHelp(helping, placed, possessions, (id) => word().state.places.get(id));
      const stayed = helpersIn(helped);
      turns.push(
        settle(
          {
            action: cause,
            actor: guestId,
            witnessed,
            senses,
            heard,
            ...(echoes.length && { echoes }),
            state,
            possessions,
            ...(latches && { latches }),
            ...(braces && { braces: activeBraces({ state, possessions, braces }) }),
            places: placed,
            ...(aboard?.size && {
              aboard: stillAboard(aboard, placed, { state, possessions }, book.wrecks),
            }),
            ...(elements && { elements }),
            helping: helped,
            ...(stayed.size && { stayed }),
            ...(borne && { borne }),
            ...(top.carried && { carried: top.carried }),
            earned,
            outcome: won ? "won" : "playing",
            ...(used && { tool: used }),
            book:
              book.changes.at(-1)?.cause === PENDING
                ? {
                    ...book,
                    changes: book.changes.map((change) =>
                      change.cause === PENDING ? { ...change, cause } : change,
                    ),
                  }
                : book,
            knows,
            tired,
            ...(holdings && { holdings }),
          },
          together(),
          event.kind === "recalled" ? decodeOpaqueId(event.objectId, "ObjectId") : undefined,
        ),
      );
      lastSeen = turns.length - 1;
      for (const member of members) {
        member.forget();
        if (member.guestId !== guestId && !table.quiet) member.observe();
      }
      return { cause, changes };
    }
    /**
     * A thing and what it came from: a piece came from the thing whose break left it, and so on.
     * For each change `falls` admits, also what that fall or blow came after, back to the act's own.
     */
    function lineage(
      changes: Book["changes"],
      objectId: string,
      falls: (change: Book["changes"][number]) => boolean = () => false,
    ): ReadonlySet<string> {
      const chain = new Set([objectId]);
      for (const at of chain)
        for (const change of changes) {
          if (change.pieces?.includes(at)) chain.add(change.thing);
          if (change.thing === at && change.after !== undefined && falls(change))
            chain.add(change.after);
        }
      return chain;
    }
    /** One change as this visitor perceived it when it happened, by the feed's own rule. */
    function whyStep(change: Book["changes"][number]): WhyStep {
      const missed = { kind: "missed" } as const;
      const index = turns.findIndex((turn) => turn.action === change.cause);
      const turn = turns[index];
      const before = turns[index - 1];
      const spaceId = before?.places.get(guestId);
      if (!turn?.witnessed || !before || spaceId === undefined) return missed;
      // What a fire brought down, no act of theirs shows them, and the fire's own work only where
      // they saw the thing before it burned away and after.
      if (change.how === "fire") {
        const inSight = (at: Turn) =>
          visitorInView(policy, at, { personaId }, at.places.get(guestId)!)?.has(change.thing);
        if (!inSight(before) || !turn.places.has(guestId) || !inSight(turn)) return missed;
      } else if (byFire(current().book.changes, change)) return missed;
      const { witnessed } = turn;
      const own = turn.actor === guestId;
      const person = own ? { ...witnessed.person, name: "You" } : witnessed.person;
      const saw = (changed: typeof witnessed.changed) => {
        const acts = witnessNamed(
          policy,
          { personaId, spaceId, id: self.id },
          { ...witnessed, person, changed: changed ?? [], before, after: turn },
        );
        for (const { perception, named } of acts)
          if (perception.kind === "act" && named) return { text: perception.text, named };
        return undefined;
      };
      const item = entityOf(change.thing);
      const view = item && visitorItem(policy, { personaId, senses: turn.senses }, item, true);
      if (!view) return missed;
      const name = capitalized(called(view));
      let act = saw([]);
      if (own) {
        // An act the feed has no words for is still the visitor's own, where they could see it.
        const lit =
          placeLight(policy, spaceId, before) !== "dark" ||
          placeLight(policy, spaceId, turn) !== "dark";
        if (!act && lit && witnessed.deed.kind === "other")
          act = { text: `You did something to ${called(view)}.`, named: [] };
      } else if (!saw(witnessed.changed)?.named.includes(change.thing)) return missed;
      if (!act) return missed;
      const things = act.named.flatMap((id) => entityOf(id)?.name ?? []);
      const became =
        change.how === "mend" || change.how === "restore"
          ? `was ${change.to} again`
          : (BECAME[change.to] ?? `was ${change.to}`);
      return {
        kind: "change",
        before: `${name} was ${change.from}.`,
        act: act.text,
        outcome: `${name} ${became}.`,
        thing: view.name,
        things: [...new Set([...things, view.name])].sort(),
        people: own ? [] : [person.name],
      };
    }
    function whyChain(thing: string): WhyChain | undefined {
      const { book } = current();
      const answer = read();
      const shown = shownThings(answer).find((entry) => entry.shown === thing);
      // A thing their answer doesn't show must be one they saw change. A step further up its chain
      // is no proof they know of it: they may have seen the crack and not the pieces. Nothing after
      // the last change of it they saw counts, not even to find what it came from.
      const upTo = shown
        ? book.changes.length
        : 1 +
          book.changes.findLastIndex(
            (change) => change.thing === thing && whyStep(change).kind !== "missed",
          );
      if (!upTo) return undefined;
      const past = book.changes.slice(0, upTo);
      const chain = lineage(past, shown?.entity ?? thing, () => true);
      const steps = past.filter((change) => chain.has(change.thing)).map(whyStep);
      if (shown) {
        const condition = answer.facts?.find(
          (fact) => fact.subject === shown.shown && fact.fact === "condition",
        )?.words;
        const here = shown.held
          ? `You carry ${called(shown.view)}.`
          : `${capitalized(called(shown.view))} is here.`;
        steps.push({
          kind: "now",
          text: condition === undefined ? here : `${here} ${condition}`,
          thing: shown.view.name,
        });
      }
      // With the thing out of view the chain ends at the last step they perceived: that anything
      // happened to it since is not theirs to know.
      const last = steps.findLastIndex((step) => step.kind !== "missed");
      return clonePlain({ thing, steps: steps.slice(0, last + 1) });
    }
    function whoLeft(thing: string): WhoLeft | { readonly refusal: Refusal } {
      const shown = shownThings(read()).find((entry) => entry.shown === thing);
      if (!shown)
        return {
          refusal: {
            code: "unknown-target",
            reason: "That is not something you have before you. Look again and use one of its ids.",
          },
        };
      if (!entityOf(shown.entity)?.media)
        return {
          refusal: { code: "not-media", reason: "Ask this about a photo, a recording or a film." },
        };
      const named = called(shown.view);
      const { at } = ownJournal(journal, guestId);
      const guests = journal.flatMap((entry) =>
        entry.kind === "started" || entry.kind === "joined" ? [entry.guestId] : [],
      );
      const guestAt = (id: string) => guests.find((guest) => journaledPerson(guest).id === id);
      const causes = leavingsOf(journal, turns, shown.entity, guestAt).map(
        ({ act, by: who, turn, position }) => {
          const { id, name } = journaledPerson(who);
          const by = { id, name: who === guestId ? "You" : name };
          const event = at(position);
          return {
            kind: act === "brought" ? ("brought" as const) : ("left" as const),
            by,
            turn,
            text: leftSentence(named, { act, who: by.name, when: `turn ${turn}` }),
            ...(event !== undefined && { event }),
          };
        },
      );
      const last = causes.at(-1);
      return clonePlain({
        thing: { id: thing, name: shown.view.name },
        by: last?.by ?? null,
        turn: last?.turn ?? null,
        text: last?.text ?? leftSentence(named),
        causes,
      });
    }
    function thingHistory(objectId?: string): ThingHistory {
      const { book } = current();
      const owner = journal[0]?.kind === "started" && journal[0].guestId === guestId;
      // The claimer keeps their claim on a thing while it lies broken, and so its whole record:
      // the asked thing's lineage, and any other thing in the chain only if they claim it too.
      const line = objectId === undefined ? undefined : lineage(book.changes, objectId);
      const claimed = objectId !== undefined && claimerOf(book, objectId) === guestId;
      const whole = (thing: string) =>
        owner || (!!line && ((claimed && line.has(thing)) || claimerOf(book, thing) === guestId));
      // Any other visitor reads their own changes, and another's only as they learned it when it
      // happened: a perception of the act that named the thing to them. That perception's ids
      // bound the pieces, spilled things and tool they are told of; the earlier condition only if
      // they saw it. Their positions are their own journal's.
      const { at } = ownJournal(journal, guestId);
      // A thing they can name now: one they have seen, or one neither hidden from them nor grouped.
      const { senses } = current();
      const known = (id: string) => {
        if (seen.names.has(id) || members.some((member) => personOf(member).id === id)) return true;
        const item = entityOf(id);
        return !!item && !item.group && !!visitorItem(policy, { personaId, senses }, item, true);
      };
      const own = (cause: number) => {
        const entry = journal[cause - 1];
        const starter = journal[0]?.kind === "started" ? journal[0].guestId : guestId;
        return entry?.kind === "action" && (entry.by ?? starter) === guestId;
      };
      const tell = (made: Book["changes"][number]): ThingChange[] => {
        const { by, ...change } = made;
        const told = { ...change, ...(by !== undefined && { by: journaledPerson(by).id }) };
        // A fire goes on where nobody watches: only the owner and the claimer read what it
        // burned, or brought down.
        if (whole(change.thing)) return [told];
        if (byFire(book.changes, made)) return [];
        const { pieces, spilled, used, from, after, on, ...rest } = told;
        if (own(change.cause)) {
          const piecesKnown = pieces?.filter(known);
          const spilledKnown = spilled?.filter(known);
          return [
            {
              ...rest,
              from,
              cause: at(change.cause)!,
              ...(piecesKnown?.length && { pieces: piecesKnown }),
              ...(spilledKnown?.length && { spilled: spilledKnown }),
              ...(used !== undefined && known(used) && { used }),
              ...(after !== undefined && known(after) && { after }),
              ...(on !== undefined && known(on) && { on }),
            },
          ];
        }
        const index = journal.findIndex(
          (entry) =>
            entry.kind === "perception" &&
            entry.cause === change.cause &&
            entry.for === guestId &&
            !!entry.named?.includes(change.thing),
        );
        const entry = journal[index];
        if (entry?.kind !== "perception") return [];
        const named = new Set(entry.named);
        const piecesNamed = pieces?.filter((id) => named.has(id));
        const spilledNamed = spilled?.filter((id) => named.has(id));
        return [
          {
            ...rest,
            ...(entry.perception.kind === "act" && { from }),
            cause: at(index + 1)!,
            ...(piecesNamed?.length && { pieces: piecesNamed }),
            ...(spilledNamed?.length && { spilled: spilledNamed }),
            ...(used !== undefined && named.has(used) && { used }),
            ...(after !== undefined && named.has(after) && { after }),
            ...(on !== undefined && named.has(on) && { on }),
          },
        ];
      };
      // Whoever reads the thing's whole record follows all it fell after; any other visitor only
      // from a fall they are told of, so what fell unseen shows them no connection.
      const chain =
        objectId === undefined
          ? undefined
          : lineage(
              book.changes,
              objectId,
              (change) => owner || claimed || tell(change).length > 0,
            );
      const changes = book.changes
        .filter((change) => !chain || chain.has(change.thing))
        .flatMap(tell);
      let shows: string | undefined;
      if (objectId !== undefined) {
        const answer = read();
        const shown = shownThings(answer).find(({ entity }) => entity === objectId)?.shown;
        shows = answer.facts
          ?.filter((fact) => fact.subject === shown && fact.fact === "condition")
          .map((fact) => fact.words)[0];
      }
      return clonePlain({ changes, ...(shows !== undefined && { shows }) });
    }
    function undo() {
      if (departed) return read(gone());
      if (together()) return read(refuse("shared-game"));
      route = undefined;
      const removed = turns.length > 1 ? turns.pop() : undefined;
      lastSeen = turns.length - 1;
      journal.push({ kind: "undo", action: removed?.action ?? null });
      return remember(journal.length, read());
    }
    function startOver() {
      if (departed) return read(gone());
      if (together()) return read(refuse("shared-game"));
      progress();
      seen = observations();
      rooms = visitedRooms(policy);
      table.charges = 0;
      costs.length = 0;
      route = undefined;
      turns.length = 1;
      lastSeen = 0;
      const position = journal.push({ kind: "start-over" });
      greet(table, guestId, position);
      return remember(position, read());
    }
    /**
     * What the scene works from: the state without other visitors' holdings, which look leaves
     * out, and the handle the scene issues each thing (`null` for one no handle reaches).
     */
    function sceneView(before: Seat) {
      const { spaceId, senses, possessions } = before;
      const own = new Set<string>(visitorInventory(possessions, personaId));
      const state = {
        ...before.state,
        entities: before.state.entities.filter(
          ({ objectId }) =>
            own.has(objectId) || !possessions.some((held) => held.objectId === objectId),
        ),
      };
      const visitor = { personaId, spaceId, senses };
      const { issued: byHandle, lost } = handlesOf(before);
      const issued = new Map<string, string | null>([...lost].map((id) => [id, null]));
      for (const [handle, id] of byHandle) issued.set(id, handle);
      return { state, visitor, issued: (itemId: string) => issued.get(itemId) };
    }
    /** Each thing the scene shows with this answer, under the handle the scene issues it. */
    /** What fastens the exits here and the things shown, and what is set against the exits. */
    function fasteningView(answer: Pick<GameAnswer, "look" | "inventory" | "light">) {
      if (!answer.look.ok || answer.light === "dark") return [];
      const seat = current();
      const view: NonNullable<GameAnswer["fastenings"]>[number][] = [];
      for (const { name } of answer.look.exits) {
        const door = doorAt(seat, name)!;
        if (door.fastening)
          view.push({
            target: name,
            kind: door.fastening.kind,
            condition: door.condition!,
            words: conditionWords(door.fastening, door.condition!, door.subject),
          });
        for (const brace of door.own) {
          const thing = called(entityOf(brace.objectId)!);
          view.push({
            target: name,
            kind: "brace",
            condition: "braced",
            words: `${capitalized(thing)} is set against ${door.subject}.`,
          });
        }
      }
      for (const { entity, shown } of shownThings(answer)) {
        const hold = thingHold(seat, entity, called(entityOf(entity)!));
        if (!hold?.fastening) continue;
        view.push({
          target: shown,
          kind: hold.fastening.kind,
          condition: hold.condition!,
          words: conditionWords(hold.fastening, hold.condition!, hold.subject, hold.to),
        });
      }
      return view;
    }
    function shownThings(answer: Pick<GameAnswer, "look" | "inventory">) {
      if (!answer.look.ok) return [];
      const { state, visitor, issued } = sceneView(current());
      const perceived = new Set([
        ...seen.names.keys(),
        ...answer.look.entities.map(({ id }) => id),
      ]);
      return sceneItems(
        answer.look,
        answer.inventory,
        perceived,
        policy,
        state,
        visitor,
        issued,
      ).map(({ item, id, held, view }) => ({ entity: item.id, shown: id, held, view }));
    }
    function scene() {
      const before = current();
      const { spaceId } = before;
      const { state, visitor, issued } = sceneView(before);
      const answer = read();
      const exits = answer.look.ok
        ? new Set(answer.look.exits.map(({ name }) => name))
        : rooms.exits(spaceId);
      const offered = actionScene(
        answer,
        exits,
        seen.names,
        policy,
        state,
        visitor,
        issued,
        protectedItems,
        decide,
      );
      for (const { id } of answer.people) {
        for (const kind of ["talk", "hush", "shove"] as const) {
          const act = { kind, characterId: id };
          if (decide(act).ok) offered.actions.push(act);
        }
      }
      return { spaceId, answer, exits, ...offered };
    }
    /**
     * What a character perceived of the active turns, oldest first: each visitor's accepted
     * action that began or ended in its place, seen where that place was lit then, else heard.
     */
    function memories(character: PrivateGameCharacter) {
      /** A line, the media it came from, and the one whose words it shows. */
      type Line = {
        readonly text: string;
        readonly media: readonly string[];
        readonly shown?: string;
        /** The author's own medium's words, which the pack holds. */
        readonly authored?: string;
      };
      const { history } = word().state;
      const persona = decodeOpaqueId(character.id, "WorldPersonaId");
      const names = maximum > 1 ? rememberedNames(journal) : [];
      const lines = turns
        .slice(1)
        .flatMap((turn, index): Line[] => [
          ...perceived(turn, index),
          ...(turn.echoes ?? []).flatMap((echo) =>
            echo.personaId === persona ? [{ text: echo.line, media: [] }] : [],
          ),
        ])
        .slice(-CHARACTER_MEMORY_LINES);
      // Each photo's or recording's words are quoted once, at the last time it was perceived.
      const quoting = new Map(
        lines.flatMap(({ shown }, index) => (shown === undefined ? [] : [[shown, index]])),
      );
      return {
        lines: lines.map(({ text, shown, authored }, index) => {
          const words =
            shown !== undefined && quoting.get(shown) === index
              ? (authored ?? options?.words?.(shown))
              : undefined;
          return words === undefined
            ? text
            : `${text} Its words are ${NO_AUTHORITY_MARKER} ${JSON.stringify(perceivedWords(words))}`;
        }),
        /** The media those lines came from, a character's own replies about them included. */
        recalled: [...new Set(lines.flatMap(({ media }) => media))].sort(),
      };
      function perceived(turn: Turn, index: number): Line[] {
        const entry = journal[turn.action - 1];
        if (entry?.kind !== "action" || turn.actor === undefined) return [];
        // Nothing of a deleted thing is remembered, whoever did what with it.
        if (table.withdrawn.size && handled(turn, entry)) return [];
        const texts = sensed(turn, index, entry, turn.actor);
        const { action, event } = entry;
        if (event.kind === "played" && "objectId" in event) {
          const { mediaId, objectId } = event;
          if (mediaId !== undefined)
            return texts.map((text) => ({ text, media: [mediaId], shown: mediaId }));
          const authored = authoredMedia(policy.entities, objectId)?.words ?? "";
          return texts.map((text) => ({ text, media: [], shown: objectId, authored }));
        }
        const media = (action.kind === "talk" && action.reply?.recalled) || [];
        // A line a character said from a deleted photo or recording goes; what it was asked stays.
        const gone = new Set(table.withdrawn.values());
        return texts.flatMap((text, at) =>
          at === 0
            ? [{ text, media: [] }]
            : media.some((id) => gone.has(id))
              ? []
              : [{ text, media }],
        );
      }
      /** Whether a turn's act had to do with a thing deleted since. */
      function handled(turn: Turn, { action, event, facts }: ActionEntry) {
        const things = [
          ...touched(event, facts),
          ...(turn.tool ? [turn.tool] : []),
          ...Object.values(event),
          ...Object.values(action),
        ];
        return things.some((id) => typeof id === "string" && table.withdrawn.has(id));
      }
      function sensed(turn: Turn, index: number, entry: ActionEntry, actor: string): string[] {
        const before = turns[index]!;
        // Where the character stood in its day when the visitor acted.
        const place = history[index]?.get(character.id) ?? character.placeId;
        // The turn's own record of where it began and ended, as a visitor who has since left is
        // gone from the latest turn's places.
        const from = turn.witnessed?.from ?? before.places.get(actor) ?? firstPlace;
        const to = turn.witnessed?.to ?? turn.places.get(actor);
        // A forcing is heard from nearby places too.
        if (turn.witnessed?.deed.kind === "force" && from !== place && to !== place) {
          const heard = forcingHeard(policy.spaces, from, place);
          return heard ? [forcingMemory(heard)] : [];
        }
        if (from !== place && to !== place) return [];
        const then = from === place ? before : turn;
        const sight = !visitorDark(policy, place, then.state, then.senses);
        // A thing as the character itself could tell it, by the feed's reading: one it never
        // discovered is "something", one of a group seen in the light is the group's.
        const observer = { personaId: persona, senses: turn.senses };
        const reading = (id: string | undefined) => {
          const entity = entityOf(id);
          const view = entity && visitorItem(policy, observer, entity, sight);
          return view ? called(view) : "something";
        };
        // In a shared game a character knows each visitor by the name the others know them by,
        // kept to one quoted line, as a visitor chose it, and by their own join order, so a
        // newcomer who took a departed visitor's name is never them.
        const who = maximum > 1 ? names[ordinalOf(journal, actor) - 1] : undefined;
        // The other visitor of a gift taken with a yes: the one who gave it.
        const { event } = entry;
        const recipient =
          event.kind === "received"
            ? (names[Number(event.from.slice("visitor-person-".length)) - 1] ?? "someone")
            : undefined;
        const exits = policy.spaces
          .find((space) => space.id === from)
          ?.exits.map(({ name }) => name);
        const deed = turn.witnessed?.deed;
        const piece = deed?.kind === "play" ? deed.piece : undefined;
        return remembered(
          entry,
          character,
          sight,
          reading,
          turn.tool,
          who,
          recipient,
          undefined,
          exits,
          piece,
          place,
        );
      }
    }
    function characterTalk(input: { readonly characterId: string; readonly topic?: string }) {
      const { characterId, topic } = input;
      const decided = decide({ kind: "talk", characterId, ...(topic !== undefined && { topic }) });
      if (!decided.ok)
        return { ok: false, refusal: { code: decided.code, reason: decided.reason } } as const;
      const character = characters.find(({ id }) => id === characterId)!;
      const { spaceId, state, senses } = current();
      const { acts } = actsOffered(character, spaceId, state, senses);
      const names = maximum > 1 ? rememberedNames(journal) : [];
      const beliefs = beliefLines(
        word().state.minds.get(characterId)!,
        (face) =>
          maximum > 1
            ? (names[Number(face.slice("visitor-person-".length)) - 1] ?? "someone")
            : "the visitor",
        (other) => called(entityOf(other)!),
      );
      const request: CharacterTalkRequest = {
        characterId,
        name: inhabitant(characterId).name,
        persona: character.persona,
        speech: character.speech,
        knew: [...(character.knew ?? [])],
        memories: memories(character).lines,
        question: topic ?? "",
        ...(beliefs.length && { beliefs }),
        ...(acts.length && { acts }),
        ...(maximum > 1 && {
          // Every visitor in join order, those who left too, as memories still name them.
          visitors: rememberedNames(journal),
        }),
      };
      return clonePlain({ ok: true, request } as const);
    }
    /** Replay the stored game, collecting this visitor's view after each turn since they joined. */
    function viewsSinceJoining(): ReadonlySet<string> {
      collecting = guestId;
      try {
        const replay = tables.get(restore(table.journal));
        return replay!.members.find((member) => member.guestId === guestId)!.views();
      } finally {
        collecting = undefined;
      }
    }
    function snapshot(): GameSnapshot {
      const { state, possessions, spaceId, earned, senses, latches, braces } = current();
      return clonePlain({
        ...read(),
        ...(latches && { latches }),
        ...(braces && { braces }),
        state,
        possessions,
        spaceId,
        earned,
        senses,
        journal,
      });
    }
    const game: PlayableGameSession = {
      read: () => read(),
      thingHistory,
      whyChain,
      whoLeft,
      standing: () => standing(table),
      act(action) {
        const ruled = action.kind === "referee" ? refereeAct(action) : undefined;
        if (ruled) return ruled;
        // A claimed try at a lift is a lift too: it reveals what a plain one does, when it happens.
        const lift = action.kind === "try" ? action.action : action;
        if (lift.kind !== "pickup" || !policy.facts?.length) return act(action);
        // Only a lift of the very thing the handle names, within the visitor's reach, reveals its
        // secrets: one the world carried out, or refused because the thing is fixed in place. A
        // test of skill's result that does not happen lifts nothing, so it reveals nothing. They
        // are told under the handle the scene shows the thing by, whatever name was sent.
        const target = resolverOf(current())(lift.objectId);
        const reached = target.ok
          ? shownThings(read()).find(({ entity }) => entity === target.objectId)
          : undefined;
        const answer = act(action);
        const tried =
          reached &&
          answer.skill?.happens !== false &&
          (answer.refusal === undefined || answer.refusal.code === "anchored")
            ? triedFacts(
                { ...policy, facts: liveFacts(current().book) },
                reached.entity,
                reached.shown,
              )
            : [];
        return tried.length ? { ...answer, facts: [...(answer.facts ?? []), ...tried] } : answer;
      },
      target(operand) {
        if (departed) return undefined;
        const before = current();
        const found = resolveVisitorTarget(policy, before, visitorOf(before), operand);
        return found.ok ? found.objectId : undefined;
      },
      contested(input) {
        if (input.kind === "try") return game.contested!(input.action);
        const fields = ["objectId", "containerId", "toolId", "targetId", "characterId", "target"];
        const operands = Object.entries(input).filter(([field]) => fields.includes(field));
        if (operands.some(([, value]) => typeof value !== "string")) return false;
        let now: ReadonlySet<string> = show(read(), new Set(shown));
        // Only here, and only when the visitor's own answers do not cover it, replay the game to
        // collect their view after every turn since they joined. It records nothing.
        if (operands.some(([, value]) => !now.has(value as string))) now = viewsSinceJoining();
        if (operands.some(([, value]) => !now.has(value as string))) return false;
        const result = decide(input);
        return !result.ok && explained(input, result).reason !== result.reason;
      },
      referee,
      skillTest,
      helping: () => current().helping ?? NO_HELP,
      characterTalk,
      undo,
      startOver,
      why,
      hint,
      hintScreen() {
        // A hint the score range refuses is never put to a decision.
        if (!Number.isSafeInteger(table.charges + (policy.game?.hints?.cost ?? 0)))
          return undefined;
        const screen = hintScreen(policy, seen, read(), current().earned, level);
        return screen && !verdicts.has(screen.key) ? screen : undefined;
      },
      wayBack: (place: string, occurrence?: number) =>
        rooms.wayBack(current().spaceId, place, occurrence),
      availableActions: () => scene().actions,
      scene() {
        const { spaceId, answer, exits, things, actions } = scene();
        const { look } = answer;
        // Public handles only: a place by its pack position, an exit by the name `move` takes.
        const place = look.ok && {
          id: placeId(spaceId),
          name: look.name,
          description: look.description,
        };
        // Only the pack's characters: an ordinary game's scene names no other visitor.
        const people = answer.people.flatMap(({ id, name, kind }) =>
          kind === "inhabitant" ? [{ id, name }] : [],
        );
        return {
          ...(place && { place }),
          ...(people.length && { people }),
          exits: waysOut(answer, exits),
          things,
          actions: [...actions, ...mediaActs(things)],
        };
      },
      hintCosts: () => {
        const { at } = ownJournal(journal, guestId);
        return clonePlain(
          costs.flatMap(({ cause, cost }) => {
            const own = at(cause);
            return own === undefined ? [] : [{ cause: own, cost }];
          }),
        );
      },
      // The visitor's own entries and positions; `snapshot().journal` keeps the whole record.
      history: () =>
        ownJournal(journal, guestId).entries.map(({ shared, entry }) => ({
          entry: clonePlain(entry.kind === "started" ? withoutDeal(entry) : entry),
          place: places.get(shared),
        })),
      perceptions: (after = 0) =>
        clonePlain(
          ownJournal(journal, guestId).entries.flatMap(
            ({ position, entry }): PrivateGameFeedEntry[] => {
              if (position <= after) return [];
              if (entry.kind === "hearing")
                return [
                  {
                    position,
                    cause: entry.cause,
                    perception: { kind: "heard", text: entry.hearing.text },
                  },
                ];
              if (entry.kind === "won" || entry.kind === "recalled")
                return [
                  {
                    position,
                    cause: entry.cause,
                    perception: { kind: entry.kind, text: entry.text },
                  },
                ];
              if (entry.kind === "perception")
                return [
                  {
                    position,
                    cause: entry.cause,
                    perception: entry.perception,
                  },
                ];
              return [];
            },
          ),
        ),
      beliefsOf: (characterId) => {
        const mind = word().state.minds.get(characterId);
        if (!mind) return undefined;
        return clonePlain({
          beliefs: mind.beliefs,
          standings: [...mind.standings].map(([face, feeling]) => ({ face, ...feeling })),
        });
      },
      feedFor: (observer) =>
        clonePlain(
          turns.flatMap((turn, index) =>
            turn.witnessed && index > 0
              ? witness(policy, observer, {
                  ...turn.witnessed,
                  before: turns[index - 1]!,
                  after: turn,
                })
              : [],
          ),
        ),
      whySounds: () => clonePlain(heardIn(turns)),
      snapshot,
      gameRows: () => worldAt(table, latest(table)),
      visitors: () =>
        members.map((member) => ({
          guestId: member.guestId,
          ...(member.name !== undefined && { name: member.name }),
        })),
      visitor: (id) => members.find((member) => member.guestId === id)?.session,
      leave() {
        if (departed) return read(gone());
        if (members.length <= 1) return read(refuse("last-visitor"));
        depart(table, guestId);
        return read();
      },
      withdraw(objectId, by) {
        const brought = journal.findLast(
          (entry) =>
            entry.kind === "action" &&
            entry.event.kind === "brought" &&
            entry.event.objectId === objectId,
        );
        if (brought?.kind !== "action" || brought.event.kind !== "brought") return false;
        if (table.withdrawn.has(objectId)) return false;
        const { mediaId, personaId: bringer } = brought.event;
        const held = turns
          .at(-1)!
          .possessions.find((possession) => possession.objectId === objectId)?.holder;
        table.withdrawn.set(objectId, mediaId);
        // Out of every turn, so that no undo brings it back.
        turns.forEach((turn, index) => {
          turns[index] = withoutBrought(turn, objectId);
        });
        const cause = journal.push({ kind: "withdrawn", objectId, mediaId, by, for: bringer });
        const tell = (guest: string, text: string) =>
          journal.push({
            kind: "perception",
            cause,
            for: guest,
            perception: { kind: "recalled", text },
          });
        const present = (guest: string) => members.some((member) => member.guestId === guest);
        if (by === "owner" && present(bringer))
          tell(bringer, "The world's owner deleted something you brought. It is gone.");
        if (by === "desk" && present(bringer))
          tell(bringer, "The file of something you brought was deleted. It is gone.");
        if (held?.kind === "persona" && held.personaId !== bringer && present(held.personaId))
          tell(held.personaId, "Something you held is gone: it was deleted.");
        for (const member of members) {
          member.forget();
          if (!table.quiet) member.observe();
        }
        return true;
      },
      remove(other) {
        if (departed) return read(gone());
        if (members[0]!.guestId !== guestId) return read(refuse("not-starter"));
        if (other === guestId || !members.some((member) => member.guestId === other))
          return read(refuse("unknown-visitor"));
        depart(table, other, guestId);
        return read();
      },
    };
    const member: Member = {
      guestId,
      ...(name !== undefined && { name }),
      personaId,
      ordinal,
      session: game,
      forget: () => {
        route = undefined;
      },
      observe: () => {
        const answer = read();
        if (collects) show(answer, shown);
        notice(answer);
      },
      views: () => show(read(), new Set(shown)),
      attempt: (action) => {
        if (departed) return false;
        const result = decide(action);
        if (!result.ok) return false;
        play(result);
        // What the characters make of this turn is folded, as an answer would, while the turn
        // before it and its journal entry are still here.
        word();
        return true;
      },
      depart: (turn, spaceId) => {
        // Called once the visitor is out of `members`, so those listed are the ones who stay.
        const people = members
          .filter((other) => turn.places.get(other.guestId) === spaceId)
          .map(personOf);
        const at = turns.indexOf(turn);
        departed = {
          turn,
          spaceId,
          people,
          word: wordOf(turns, journal, at < 0 ? turns.length - 1 : at),
        };
        route = undefined;
      },
    };
    members.push(member);
    tables.set(game, table);
    return member;
  }

  /** A place's public handle: its position in the pack, never its id. */
  const placeId = (spaceId: string) =>
    `visitor-place-${policy.spaces.findIndex(({ id }) => id === spaceId)}`;
  // A recorded name is a trimmed one the game accepts.
  const named = (name: string) => name === name.trim() && !nameRefusal(name);
  let caves: ReturnType<typeof caveSessions> | undefined;
  const cavesOnce = () =>
    (caves ??= caveSessions({ policy, state }, firstPlace, {
      left: refuse("left"),
      shared: refuse("shared-game"),
      lastVisitor: refuse("last-visitor"),
      notStarter: refuse("not-starter"),
      unknownVisitor: refuse("unknown-visitor"),
    }));
  // Each cave session's own seats, for joining and naming.
  const caveSeats = new WeakMap<PrivateGameSession, CaveMemberSession>();
  let expeditions: ReturnType<typeof expeditionSessions> | undefined;
  function restore(history: readonly GameEvent[]): PlayableGameSession {
    if (policy.game?.expedition) {
      expeditions ??= expeditionSessions({ policy, state }, firstPlace);
      return caveSession(expeditions.restore(history), placeId);
    }
    if (policy.game?.cave)
      return caveSession(
        cavesOnce().restore(
          history,
          (members, finished, name) =>
            !admission(members, finished, name) && (name === undefined || named(name)),
        ),
        placeId,
        caveSeats,
      );
    const start = history[0];
    if (start?.kind !== "started") throw new Error("Missing game start");
    if ((start.name !== undefined && !named(start.name)) || agreement(start.agreed))
      throw new Error("Inconsistent game journal");
    // A game with holdings is dealt again where its journal says, never anew.
    const table = open(start, undefined, dealer?.at(start.deal));
    const game = table.members[0]!.session;
    const by = (guestId: string | undefined) => {
      const member =
        guestId === undefined ? game : table.members.find((m) => m.guestId === guestId)?.session;
      if (!member) throw new Error("Inconsistent game journal");
      return member;
    };
    const wasReplaying = replaying;
    replaying = true;
    try {
      for (const entry of history) {
        switch (entry.kind) {
          case "joined":
            if (
              seatRefusal(table, entry.name) ||
              (entry.name !== undefined && !named(entry.name)) ||
              agreement(entry.agreed)
            )
              throw new Error("Inconsistent game journal");
            enter(table, entry.guestId, entry.name, entry.agreed);
            break;
          case "action":
            by(entry.by).act(journaledAction(entry));
            break;
          case "warned":
            by(entry.by).act(entry.action);
            break;
          case "left": {
            const { members } = table;
            if (
              members.length <= 1 ||
              !members.some((member) => member.guestId === entry.guestId) ||
              (entry.by !== undefined &&
                (entry.by === entry.guestId || members[0]!.guestId !== entry.by))
            )
              throw new Error("Inconsistent game journal");
            depart(table, entry.guestId, entry.by);
            break;
          }
          case "hint-request":
            by(entry.by).hint(entry.screen);
            break;
          case "withdrawn":
            if (!game.withdraw?.(entry.objectId, entry.by))
              throw new Error("Inconsistent game journal");
            break;
          case "undo":
            game.undo();
            break;
          case "start-over":
            game.startOver();
            break;
        }
      }
    } finally {
      replaying = wasReplaying;
    }
    // Recompute awards and control targets; a missing or altered fact invalidates the history.
    const snapshot = game.snapshot();
    if (!bytesEqual(canonicalBytes(history), canonicalBytes(snapshot.journal)))
      throw new Error("Inconsistent game journal");
    return game;
  }

  return {
    cave(issuer: GameIssuer) {
      if (issuer !== trustedIssuer) throw new Error("Untrusted game issuer");
      return caveGames(bindCave({ policy, state }, firstPlace), issuer);
    },
    expedition(issuer: GameIssuer) {
      if (issuer !== trustedIssuer) throw new Error("Untrusted game issuer");
      return expeditionGames(bindExpedition({ policy, state }, firstPlace), issuer);
    },
    /**
     * Serves the winnability check of a game for several visitors. A position is a shared turn and
     * the present visitors in join order; every step seats a fresh table holding only that turn and
     * plays through the game's own rules, so the search, not the table, counts turns to the limit.
     */
    sharedPlay(issuer: GameIssuer) {
      if (issuer !== trustedIssuer) throw new Error("Untrusted game issuer");
      const { gameId } = issuer.issue();
      type Position = {
        readonly turn: Turn;
        readonly guests: readonly string[];
      };
      function seat({ turn, guests }: Position) {
        const table: Table = {
          gameId,
          turns: [turn],
          journal: guests.map((guestId, index) =>
            index ? { kind: "joined", guestId } : { kind: "started", gameId, guestId },
          ),
          costs: [],
          verdicts: new Map(),
          withdrawn: new Map(),
          members: [],
          shared: guests.length > 1 || turn.shared === true,
          charges: 0,
          quiet: true,
        };
        for (const [index, guestId] of guests.entries())
          session(table, guestId, undefined, index + 1);
        return table;
      }
      // The search asks everything of one position before the next, so the table it last seated
      // serves them all: reading changes nothing, and an act is rolled back once its turn is taken.
      let last: { readonly position: Position; readonly table: Table } | undefined;
      const view = (position: Position) => {
        if (last?.position !== position) last = { position, table: seat(position) };
        return last.table;
      };
      const member = (table: Table, guestId: string) =>
        table.members.find((seated) => seated.guestId === guestId)!;
      return {
        entry: firstPlace,
        initial: (guestId: string): Position => ({
          turn: { ...origin, places: new Map([[guestId, firstPlace]]) },
          guests: [guestId],
        }),
        /** Each present visitor's snapshot, in join order. */
        snapshots: (position: Position) =>
          view(position).members.map(({ session }) => ordinarySnapshot(session.snapshot())),
        /** The position after `guestId`'s accepted action, or undefined when the game refuses it. */
        act(position: Position, guestId: string, action: GameAction): Position | undefined {
          const table = view(position);
          const { length } = table.journal;
          try {
            if (!member(table, guestId).attempt(action)) return undefined;
            const turn = table.turns.at(-1)!;
            // The position holds its latest turn alone, so it keeps how far the characters' days are.
            const dated = characters.some(({ rounds }) => rounds);
            return {
              turn: dated ? { ...turn, day: (position.turn.day ?? 0) + 1 } : turn,
              guests: position.guests,
            };
          } finally {
            table.turns.length = 1;
            table.journal.length = length;
          }
        },
        /**
         * Each gift `guestId` could offer: every thing they carry to every visitor beside them, by
         * its id and by its name, since a group or another thing here can make the id ambiguous.
         */
        gifts(position: Position, guestId: string): GameAction[] {
          const { inventory, people } = member(view(position), guestId).session.read();
          return people.flatMap(({ id: characterId }) =>
            inventory.flatMap(({ id, name }) =>
              // A name is an operand the visitor may type, as the game resolves it.
              [...new Set([id, name as ObjectId])].map((objectId) => ({
                kind: "give" as const,
                objectId,
                characterId,
              })),
            ),
          );
        },
        /**
         * Each mark or discovery the referee could give `guestId` where they stand. Its act and
         * examine offers are the named actions the search already tries, or change nothing.
         */
        rulings(position: Position, guestId: string): GameAction[] {
          const action = "search";
          const menu = member(view(position), guestId).session.referee({
            action,
          });
          if (!menu.ok) return [];
          return menu.request.offers.flatMap(({ tool: _tool, target: _target, ...ruling }) =>
            ruling.kind === "mark" || ruling.kind === "found"
              ? [{ kind: "referee" as const, action, ruling }]
              : [],
          );
        },
        join: ({ turn, guests }: Position, guestId: string): Position => {
          // The search seats a new visitor under a name that may have left: what that one last
          // carried stays a departed visitor's. The mark has outer whitespace, which no decoded
          // persona or guest id can have, so it never names a visitor in the search.
          const gone = ` ${guestId}` as WorldPersonaId;
          const carried =
            turn.carried &&
            new Map([...turn.carried].map(([id, by]) => [id, by === guestId ? gone : by]));
          return {
            turn: settle({ ...seated(turn, guestId), ...(carried && { carried }) }, true),
            guests: [...guests, guestId],
          };
        },
        leave(position: Position, guestId: string): Position {
          const table = seat(position);
          depart(table, guestId);
          return {
            turn: table.turns.at(-1)!,
            guests: position.guests.filter((guest) => guest !== guestId),
          };
        },
      };
    },
    /** Why `name` cannot be a visitor's in a new game, or in `game` when given. */
    nameRefusal(name: string, game?: PrivateGameSession): Refusal | undefined {
      const cave = game && caveSeats.get(game);
      return nameRefusal(name, cave?.visitors() ?? ((game && tables.get(game)?.members) || []));
    },
    /** Why a player agreeing to `agree` may not start or join a game here: harm needs their yes. */
    agreementRefusal(agree?: readonly string[]): Refusal | undefined {
      return agreement(agree);
    },
    /**
     * `name`, when given, must pass `nameRefusal`, and `agree` must pass `agreementRefusal`; a
     * refused one is the host's bug.
     */
    /** `deal`, a recorded start's, deals a copy of that game its hands; else the next are dealt. */
    start(
      issuer: GameIssuer,
      options?: {
        readonly name?: string;
        readonly agree?: readonly string[];
        readonly deal?: DealStart;
        /** The session is a search's, which looks at far more turns than anyone plays. */
        readonly search?: true;
      },
    ): PlayableGameSession {
      if (issuer !== trustedIssuer) throw new Error("Untrusted game issuer");
      const refused = agreement(options?.agree);
      if (refused) throw new Error(refused.reason);
      const name = options?.name;
      if (name !== undefined) {
        const refusal = nameRefusal(name);
        if (refusal) throw new Error(refusal.reason);
        if (policy.game?.expedition) throw new Error("An expedition names no visitor");
      }
      if (policy.game?.cave)
        return caveSession(cavesOnce().start(issuer.issue(), name?.trim()), placeId, caveSeats);
      if (policy.game?.expedition) {
        expeditions ??= expeditionSessions({ policy, state }, firstPlace);
        return caveSession(expeditions.start(issuer.issue()), placeId);
      }
      const { gameId, guestId } = issuer.issue();
      const table = open(
        {
          gameId,
          guestId,
          ...(name !== undefined && { name: name.trim() }),
          ...(options?.agree && { agreed: options.agree }),
        },
        undefined,
        options?.deal ? dealer?.at(options.deal) : dealer?.next(),
      );
      if (!options?.search) table.began = latest(table);
      return table.members[0]!.session;
    },
    /** Bring a new visitor, issued a guest id, into `game` at its entry. */
    join(
      issuer: GameIssuer,
      game: PrivateGameSession,
      options?: { readonly name?: string; readonly agree?: readonly string[] },
    ): JoinResult {
      if (issuer !== trustedIssuer) throw new Error("Untrusted game issuer");
      const cave = caveSeats.get(game);
      if (cave) {
        const refusal = admission(cave.visitors(), cave.standing().finished, options?.name);
        if (refusal) return { ok: false, refusal };
        const seat = cave.enter(issuer.issue().guestId, options?.name?.trim());
        return { ok: true, session: caveSession(seat, placeId, caveSeats) };
      }
      const table = tables.get(game);
      if (!table) return { ok: false, refusal: refuse("single-visitor") };
      const refusal = seatRefusal(table, options?.name) ?? agreement(options?.agree);
      if (refusal) return { ok: false, refusal };
      const { guestId } = issuer.issue();
      return {
        ok: true,
        session: enter(table, guestId, options?.name?.trim(), options?.agree).session,
      };
    },
    /**
     * `kept`, when the host still has it, is `gameRows()` of its earlier session of this game: its
     * live world moves on to this session by the rows that differ, and its `changes()` count from here.
     */
    resume(
      issuer: GameIssuer,
      history: readonly GameEvent[],
      kept?: GameRows,
    ): PlayableGameSession {
      if (issuer !== trustedIssuer) throw new Error("Untrusted game issuer");
      const game = restore(history);
      const table = tables.get(game);
      if (table) {
        table.began = latest(table);
        if (kept) table.world = GameWorld.open(state, table.began, kept);
      }
      return game;
    },
    replay(history: readonly GameEvent[]): PrivateGameSnapshot {
      return restore(history).snapshot();
    },
    /**
     * Where the next new game with holdings would start its shuffle; undefined without holdings.
     * Keep it after each start and pass it back as `dealt`, so a world opened again never deals a
     * game it already dealt.
     */
    dealt(): DealStart | undefined {
      return dealer?.dealt();
    },
  };
}
