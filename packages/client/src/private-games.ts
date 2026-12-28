import {
  type BrowserScope,
  ContractDecodeError,
  decodeBrowserScope,
  decodeClientForms,
  decodeMediaEntitlements,
  decodeNarrator,
  decodeRunWalk,
  integer,
  literal,
  type MediaPresentation,
  nonNegativeInteger,
  record,
  string,
} from "@clockgrove/contracts/client";
import { choice, coded, type Decode, fieldsAt, list, yes } from "./decode.js";
import { type Traced, type TraceOptions, traced } from "./trace.js";
import { type TurnMediaRequest, turnDecoder, turnRequest } from "./turn-media.js";
import { refusalFrom } from "./world-client.js";

const fields = fieldsAt("privateGame");

const use = choice("strike", "pry", "open", "consume");
const sense = choice("listen", "touch", "light", "extinguish");
const sound = choice("sound-stopped", "sound-returned");
/** How a test of skill went, and whether the player's app claimed it or the rules gave it. */
const skill = {
  test: string,
  result: choice("good", "fair", "poor"),
  source: choice("app-claim", "fair-default"),
};
const actions = [
  "move",
  "pickup",
  "drop",
  "put",
  "use",
  "light",
  "extinguish",
  "refill",
  "listen",
  "touch",
  "talk",
  "say",
  "whisper",
  "give",
  "wait",
  "pour",
  "recall",
  "deposit",
  "unfasten",
  "fasten",
  "force",
  "brace",
  "teach",
  "learn",
  "read",
  "rest",
  "referee",
  "hit",
  "mend",
  "bar",
  "claim",
  "allow",
  "restore",
  "lift",
  "hold",
  "leg-up",
  "steady",
  "accept",
  "decline",
  "let-go",
  "show",
  "pass",
  "play",
  "bring",
  "shove",
  "hush",
] as const;

function text(value: unknown, path: string) {
  const result = string(value, path);
  if (!result) throw new ContractDecodeError(path, "expected a nonempty string");
  return result;
}

/** Free text follows visitor speech rules: 1–512 UTF-16 code units, not blank, well-formed, no NUL. */
function refereeText(value: unknown, path: string) {
  const text = string(value, path);
  if (text.length > 512 || text.trim() === "" || text.includes("\u0000") || !text.isWellFormed())
    throw new ContractDecodeError(path, "expected 1-512 characters of well-formed text");
  return text;
}

function refereeAction(value: unknown, path: string) {
  return fields(
    { kind: choice("referee"), action: refereeText },
    { toolId: string, targetId: string },
  )(value, path);
}

function normalizedAction(value: unknown, path: string) {
  const kind = literal(record(value, path).kind, actions, path);
  switch (kind) {
    case "move":
      return fields({ kind: choice(kind), exit: string })(value, path);
    case "pickup":
    case "drop":
    // In a game someone joined, from the entry: call back a thing another visitor holds.
    case "recall":
    // In a cave, at home: bank a carried treasure; drop only sets a thing down.
    case "deposit":
      return fields({ kind: choice(kind), objectId: string })(value, path);
    case "put":
      return fields({ kind: choice(kind), objectId: string, containerId: string })(value, path);
    // Pour a carried holder into another holder or onto a thing; without `into`, onto the ground.
    case "pour":
      return fields({ kind: choice(kind), objectId: string }, { into: string })(value, path);
    case "use":
      return fields({ kind: choice(kind), targetId: string, toolId: string, use })(value, path);
    case "light":
    case "extinguish":
      return fields({ kind: choice(kind), target: string })(value, path);
    // In an expedition: refill the carried light from the place named `from`.
    case "refill":
      return fields({ kind: choice(kind), target: string, from: text })(value, path);
    case "listen":
    case "touch":
    case "wait":
      return fields({ kind: choice(kind) })(value, path);
    case "talk":
      return fields({ kind: choice(kind), characterId: string }, { topic: text })(value, path);
    // Push a character here, or ask one not to tell what it knows of you.
    case "shove":
    case "hush":
      return fields({ kind: choice(kind), characterId: string })(value, path);
    case "say":
      return fields({ kind: choice(kind), text })(value, path);
    // Speech only the named visitor or inhabitant hears.
    case "whisper":
      return fields({ kind: choice(kind), personId: string, text })(value, path);
    // To a character at once; to another visitor an offer they take with accept, help give.
    case "give":
      return fields({ kind: choice(kind), objectId: string, characterId: string })(value, path);
    // What fastens an exit here, by its name, or a thing, by its handle.
    case "unfasten":
    case "fasten":
      return fields({ kind: choice(kind), target: text }, { word: text })(value, path);
    case "force":
      return fields({ kind: choice(kind), target: text }, { toolId: string })(value, path);
    // Set a carried thing against an exit here.
    case "brace":
      return fields({ kind: choice(kind), objectId: string, exit: text })(value, path);
    // Know-how by its id, to or from a person here.
    case "teach":
      return fields({ kind: choice(kind), knowHow: text, to: text })(value, path);
    case "learn":
      return fields({ kind: choice(kind), knowHow: text, from: text })(value, path);
    case "read":
      return fields({ kind: choice(kind), objectId: string })(value, path);
    // In a game with tiredness: rest a turn.
    case "rest":
      return fields({ kind: choice(kind) })(value, path);
    case "referee":
      return refereeAction(value, path);
    // Strike a thing in reach, or a visitor where the pack allows harm, with a carried tool.
    case "hit":
      return fields({ kind: choice(kind), toolId: text, targetId: text })(value, path);
    case "mend":
      return fields({ kind: choice(kind), targetId: text, materialId: text, toolId: text })(
        value,
        path,
      );
    case "bar":
      return fields({ kind: choice(kind), objectId: text, targetId: text })(value, path);
    case "claim":
      return fields({ kind: choice(kind), objectId: text })(value, path);
    // The claimer lets the visitor `personId` damage the thing.
    case "allow":
      return fields({ kind: choice(kind), objectId: text, personId: text })(value, path);
    // The game's starter puts a broken thing back, by its pack id or name.
    case "restore":
      return fields({ kind: choice(kind), objectId: text })(value, path);
    // Ask a person here to lift a thing with you, or for a leg up or a steadied way.
    case "lift":
      return fields({ kind: choice(kind), objectId: string, personId: string })(value, path);
    // Ask a person here to hold a thing, or hold a carried thing, a lit light say, to another.
    case "hold":
      return "targetId" in record(value, path)
        ? fields({ kind: choice(kind), objectId: string, targetId: string })(value, path)
        : fields({ kind: choice(kind), objectId: string, personId: string })(value, path);
    case "leg-up":
    case "steady":
      return fields({ kind: choice(kind), exit: string, personId: string })(value, path);
    // Answer the ask of the person `personId`.
    // A yes names the ask it agrees to, as the answer's together lists it.
    case "accept":
      return fields(
        {
          kind: choice(kind),
          personId: string,
          help: choice("lift", "leg-up", "hold", "steady", "give"),
        },
        { objectId: string, exit: string },
      )(value, path);
    case "decline":
      return fields({ kind: choice(kind), personId: string })(value, path);
    case "let-go":
      return fields({ kind: choice(kind) })(value, path);
    // A piece the visitor holds, to one visitor here, or played for everyone here.
    case "show":
    case "pass":
      return fields({ kind: choice(kind), pieceId: text, personId: text })(value, path);
    // A held piece, or a photograph or recording someone brought, by its id in look.
    case "play":
      return "objectId" in record(value, path)
        ? fields({ kind: choice(kind), objectId: string })(value, path)
        : fields({ kind: choice(kind), pieceId: text })(value, path);
    // A photo or recording of the visitor's own that passed the media desk, by its item id.
    case "bring":
      return fields({ kind: choice(kind), item: text })(value, path);
  }
}

/** A character's answer as a talk's journal entry keeps it. */
function characterReply(value: unknown, path: string) {
  const source = literal(record(value, path).source, ["model", "fallback"] as const, path);
  // The act it took on what it believes of the visitor, and whom a fetch brought.
  const took = {
    act: choice("forgive", "refuse", "fetch", "guard", "warn", "question"),
    fetched: text,
  };
  return source === "model"
    ? fields({ text, source: choice(source) }, took)(value, path)
    : fields({ text, source: choice(source), why: choice("off", "budget", "failed") }, took)(
        value,
        path,
      );
}

/** A journaled action: a talk also carries the answer it got, which no client submits. */
function journaledAction(value: unknown, path: string) {
  return record(value, path).kind === "talk"
    ? fields({ kind: choice("talk"), characterId: string }, { topic: text, reply: characterReply })(
        value,
        path,
      )
    : normalizedAction(value, path);
}

function observation(value: unknown, path: string) {
  const kind = literal(record(value, path).kind, ["status", "inventory", "examine"] as const, path);
  return kind === "examine"
    ? fields(
        { kind: choice(kind) },
        { objectId: string, sense: choice("look", "touch", "smell", "listen") },
      )(value, path)
    : fields({ kind: choice(kind), characterId: string })(value, path);
}

/** A test of skill's try: the player's app claims how it went; the game decides what it causes. */
function skillTry(value: unknown, path: string) {
  return fields({
    kind: choice("try"),
    result: skill.result,
    action: normalizedAction,
  })(value, path);
}

export type PrivateGameAction =
  | ReturnType<typeof observation>
  | ReturnType<typeof normalizedAction>
  | ReturnType<typeof skillTry>;

export function decodePrivateGameAction(value: unknown, path = "action"): PrivateGameAction {
  const { kind } = record(value, path);
  if (kind === "status" || kind === "inventory" || kind === "examine")
    return observation(value, path);
  if (kind === "try") return skillTry(value, path);
  return normalizedAction(value, path);
}

export const PRIVATE_GAME_REFEREE_REFUSAL_CODES = [
  "no-effect",
  "referee-off",
  "referee-budget",
  "referee-unavailable",
] as const;
export type PrivateGameRefereeRefusalCode = (typeof PRIVATE_GAME_REFEREE_REFUSAL_CODES)[number];

function boolean(value: unknown, path: string) {
  if (typeof value !== "boolean") throw new ContractDecodeError(path, "expected a boolean");
  return value;
}

function mark(value: unknown, path: string) {
  if (value !== 1 && value !== 2 && value !== 3)
    throw new ContractDecodeError(path, "expected 1, 2 or 3");
  return value;
}

/** The AI referee's decision on a free-text action, also the shared visitor referee outcome. */
export const decodeRefereeRuling = fields(
  {
    changed: boolean,
    reason: string,
    disclosure: fields({ voiceMode: choice("interpreted"), text: string }),
  },
  {
    mark,
    toolId: string,
    targetId: string,
    /** The named act a free-text action was played as. */
    act: (value: unknown, path: string) => normalizedAction(value, path),
    /** The sense and subject a free-text examination was answered as. */
    examined: fields({ sense: choice("look", "touch", "smell", "listen") }, { objectId: string }),
    code: string,
    confirmed: (v: unknown, p: string) => {
      if (v !== true) throw new ContractDecodeError(p, "expected true");
      return v;
    },
  },
);
export type RefereeRuling = ReturnType<typeof decodeRefereeRuling>;

const travelCodes = ["not-joined", "unknown-space", "no-exit", "too-dark", "entry-denied"] as const;
const refusalCodes = [
  ...travelCodes,
  "won",
  "turn-limit",
  "unknown-target",
  "group",
  "not-light",
  "light-unchanged",
  "state-condition",
  "policy-denied",
  "unavailable",
  "anchored",
  "space-only",
  "invalid-crossing",
  "wrong-placement",
  "not-held",
  "inaccessible",
  "full",
  "unknown-use",
  "same-object",
  "tool-unreachable",
  "target-unreachable",
  "tool-unsupported",
  "target-unsupported",
  "missing-physics",
  "unusable",
  "already-opened",
  "hints-off",
  "no-hint",
  "unknown-character",
  "not-present",
  "declined",
  "guarded",
  "board-changed",
  "confirm",
  "shared-game",
  "not-at-entry",
  "last-visitor",
  "not-starter",
  "unknown-visitor",
  "no-skill-test",
  "unknown-skill-result",
  "skill-not-yours",
  "harm-not-agreed",
  "no-matter",
  "not-damaged",
  "wrong-material",
  "no-tool",
  "no-know-how",
  "sealed",
  "not-empty",
  "too-much",
  "does-not-fit",
  "cannot-bar",
  "nothing-to-bar",
  "barred",
  "claimed",
  "not-yours",
  "not-owner",
  "not-broken",
  "would-fall",
  "no-harm",
  "too-laden",
  "too-wide",
  "no-footing",
  "too-heavy-for-way",
  "out-of-reach",
  "unsteady",
  "cannot-help",
  "busy",
  "no-need",
  "not-asked",
  "not-together",
  "stays",
  "needs-piece",
  "not-carried",
  "not-a-holder",
  "empty",
  "mixed",
  "burned-away",
  ...PRIVATE_GAME_REFEREE_REFUSAL_CODES,
] as const;
export const privateGameRefusalCodes: readonly PrivateGameRefusalCode[] = refusalCodes;
export type PrivateGameRefusalCode = (typeof refusalCodes)[number];
const refusalFields = { code: string, reason: string };
/** A code newer than this client decodes with its reason, marked `unknownCode: true`. */
const refusal = coded(fields(refusalFields), ...refusalCodes);
export type PrivateGameRefusal = ReturnType<typeof refusal>;

const hintLevel = choice("nudge", "pointer", "answer");
function flag(value: unknown, path: string) {
  if (typeof value !== "boolean") throw new ContractDecodeError(path, "expected a boolean");
  return value;
}

const assisted = {
  assists(value: unknown, path: string): true {
    if (value !== true) throw new ContractDecodeError(path, "expected true");
    return value;
  },
};

export const decodePrivateGameAssists = fields({ assists: flag });
export type PrivateGameAssists = ReturnType<typeof decodePrivateGameAssists>;

const assistsOff = fields({ refusal: fields({ code: choice("hints-off"), reason: string }) });
const wayBack = fields({
  ...assisted,
  path: nullable(list(fields({ exit: string, place: string }))),
});
export function decodePrivateGameWayBack(value: unknown, path = "privateGame") {
  return "refusal" in record(value, path) ? assistsOff(value, path) : wayBack(value, path);
}
export type PrivateGameWayBack = ReturnType<typeof decodePrivateGameWayBack>;

const availableActions = fields({ ...assisted, actions: list(normalizedAction) });
export function decodePrivateGameActions(value: unknown, path = "privateGame") {
  return "refusal" in record(value, path) ? assistsOff(value, path) : availableActions(value, path);
}
export type PrivateGameActions = ReturnType<typeof decodePrivateGameActions>;

const hintRefusal = fields({ refusal }, assisted);
const hintAnswer = fields({
  ...assisted,
  hint: fields({ level: hintLevel, cost: nonNegativeInteger, text: string }),
});
export function decodePrivateGameHint(value: unknown, path = "privateGame") {
  return "refusal" in record(value, path) ? hintRefusal(value, path) : hintAnswer(value, path);
}
export type PrivateGameHint = ReturnType<typeof decodePrivateGameHint>;

function proper(value: unknown, path: string) {
  if (value !== true) throw new ContractDecodeError(path, "expected true");
  return value;
}
/** How a pack says a name reads in a sentence; absent when the pack declares nothing. */
const reading = { proper, article: string };
export type PrivateGameNameReading = { proper?: true; article?: string };

function look(value: unknown, path: string) {
  const { ok } = record(value, path);
  if (typeof ok !== "boolean") throw new ContractDecodeError(path, "expected a look result");
  if (!ok)
    return coded(
      fields({ ok: () => false as const, code: string, reason: string }),
      ...travelCodes,
    )(value, path);
  return fields(
    {
      ok: () => true as const,
      name: string,
      description: string,
      exits: list(
        fields(
          { name: string },
          {
            to: string,
            destination: string,
            destinationProper: proper,
            destinationArticle: string,
          },
        ),
      ),
      entities: list(
        fields(
          { id: string, name: string, description: string },
          {
            damageEventId: string,
            lit: boolean,
            ...reading,
            // A thing in an open container: what holds it, as look shows that holder.
            container: fields({ id: string, name: string }, reading),
          },
        ),
      ),
    },
    { spaceId: string, selfId: string, ...reading },
  )(value, path);
}

const light = choice("daylight", "lantern", "dark");
export function decodePrivateGameLight(value: unknown, path = "light") {
  return light(value, path);
}
export type PrivateGameLight = ReturnType<typeof decodePrivateGameLight>;

export const decodePrivateGamePerson = fields(
  { id: string, name: string, kind: choice("visitor", "inhabitant") },
  reading,
);
export type PrivateGamePerson = ReturnType<typeof decodePrivateGamePerson>;

export const decodePrivateGameSpeech = fields({ speaker: decodePrivateGamePerson, text: string });
export type PrivateGameSpeech = ReturnType<typeof decodePrivateGameSpeech>;

const medium = choice("photograph", "recording", "film");
/**
 * A brought photo's or recording's random id at the desk, and its words while the world keeps them;
 * or the words and asset the pack's author gave their own.
 */
const shownMedia = { mediaId: string, words: string, assetId: string };

export function decodePrivateGamePerception(value: unknown, path = "perception") {
  const kinds = [
    "speech",
    "arrived",
    "left",
    "act",
    "heard",
    "won",
    "light",
    "fire",
    "recalled",
    "media",
  ] as const;
  const kind = literal(record(value, path).kind, kinds, path);
  switch (kind) {
    case "heard":
    case "won":
    // Another visitor called back at the entry a thing this visitor held.
    case "recalled":
      return fields({ kind: choice(kind), text: string })(value, path);
    // `private` marks a whisper meant for this visitor alone.
    case "speech":
      return fields(
        { kind: choice(kind), speaker: decodePrivateGamePerson, text: string },
        { private: yes },
      )(value, path);
    // A fire's light, smoke or sound reached the visitor.
    case "fire":
      return fields({
        kind: choice(kind),
        sense: choice("sight", "smell", "hearing"),
        text: string,
      })(value, path);
    // The light in the visitor's place changed.
    case "light":
      return fields({ kind: choice(kind), light, text: string })(value, path);
    case "arrived":
    case "left":
      return fields({ kind: choice(kind), person: decodePrivateGamePerson })(value, path);
    case "act":
      return fields({ kind: choice(kind), person: decodePrivateGamePerson, text: string })(
        value,
        path,
      );
    // Someone here showed a photograph or film, or played a recording.
    case "media":
      return fields(
        { kind: choice(kind), person: decodePrivateGamePerson, text: string, medium },
        shownMedia,
      )(value, path);
  }
}
export type PrivateGamePerception = ReturnType<typeof decodePrivateGamePerception>;

export const decodePrivateGamePerceptions = fields(
  {
    perceptions: list(
      fields({
        position: positiveInteger,
        cause: nonNegativeInteger,
        perception: decodePrivateGamePerception,
      }),
    ),
  },
  assisted,
);
export type PrivateGamePerceptions = ReturnType<typeof decodePrivateGamePerceptions>;

export interface PrivateGamePerceptionsOptions {
  readonly after?: number;
  readonly waitMs?: number;
}

function factValue(value: unknown, path: string): number | string | readonly string[] {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return list(string)(value, path);
  throw new ContractDecodeError(path, "expected a number, a string or a list of strings");
}

/** Taught by a person, read in a thing, or worked out by a deed. */
function knowHowCause(value: unknown, path: string) {
  const kind = choice("taught", "read", "worked-out")(record(value, path).kind, path);
  switch (kind) {
    case "taught":
      return fields({ kind: choice(kind) }, { by: text })(value, path);
    case "read":
      return fields({ kind: choice(kind) }, { thing: text })(value, path);
    case "worked-out":
      return fields({ kind: choice(kind) }, { by: fact })(value, path);
  }
}

export const decodeMixDistance = positiveInteger;

/** A standing sound as heard from a place: by its description, with the exit it comes through. */
export const decodeHeardSound = fields(
  { sound: string, text: string },
  { exit: string, distanceM: positiveInteger },
);
export type HeardSound = ReturnType<typeof decodeHeardSound>;

/** A plain fact the visitor's senses reach, as data and in words. */
const knownFact = fields({
  subject: string,
  fact: string,
  senses: list(choice("sight", "touch", "smell", "hearing", "trying")),
  value: factValue,
  words: string,
});

export const decodePerformed = fields({
  kind: choice("move", "pickup", "put", "light", "extinguish"),
  target: string,
});
const player = { gameId: string, guestId: string };
const score = { score: integer };
const scoreDetails = { ...assisted, maximumScore: positiveInteger, rank: string };
export const decodePrivateGameAnswer = fields(
  {
    ...player,
    ...score,
    turn: nonNegativeInteger,
    outcome: choice("playing", "won"),
    look,
    light: decodePrivateGameLight,
    inventory: list(
      fields({ id: string, name: string, description: string }, { lit: boolean, ...reading }),
    ),
    people: list(decodePrivateGamePerson),
  },
  {
    ...scoreDetails,
    /**
     * In a private game: how many times the visitor has changed place so far. Equal in two answers,
     * they were given in the same place, though the dark names none.
     */
    moves: nonNegativeInteger,
    performed: decodePerformed,
    speech: list(decodePrivateGameSpeech),
    narrator: decodeNarrator,
    refusal,
    ruling: decodeRefereeRuling,
    sounds: list(string),
    /** Each of `sounds` by its description, with the exit a distant one comes through. */
    heard: list(decodeHeardSound),
    found: list(fields({ id: string, name: string }, reading)),
    /** The recorded character choices behind the turn, live or with models off. */
    explanations: list(string),
    /** In a game with limited light: the light and how much of its capacity is left. */
    lightLeft: fields(
      {
        id: string,
        name: string,
        left: nonNegativeInteger,
        capacity: positiveInteger,
      },
      reading,
    ),
    /** Only for a pack with plain facts: the facts the visitor's senses reach from here. */
    facts: list(knownFact),
    /** In a game with know-how: what the visitor knows, each with how they came to know it. */
    knowHow: list(fields({ id: string, name: string, cause: knowHowCause })),
    /** In a game with tiredness: the visitor's, from 0 to the pack's limit. */
    tiredness: fields({ level: nonNegativeInteger, limit: positiveInteger }),
    /** In a game that allows harm: how hurt the visitor's own body is. */
    hurt: choice("bruised", "hurt"),
    /** Only for a pack with carrying: how laden the visitor is, and what that does. */
    load: fields({
      band: choice("easy", "heavy", "too-much"),
      words: string,
      effects: fields({ noise: choice("quiet", "loud"), climb: boolean, squeeze: boolean }),
    }),
    /** Only after an act a test of skill covers: its result, whose word it is, and what it did. */
    skill: fields({ ...skill, happens: boolean, words: string }),
    /** Only after an act that showed or played a photo, recording or film; `pass` opens its file. */
    media: fields({ objectId: string, medium }, { ...shownMedia, pass: string }),
    /** In a shared game: asks waiting on this visitor or theirs, and help in force. */
    together: list(
      fields(
        {
          kind: choice("asked", "asking", "with"),
          person: decodePrivateGamePerson,
          help: choice("lift", "leg-up", "hold", "steady", "give"),
          text: string,
        },
        { objectId: string, exit: string },
      ),
    ),
    /** In a game with holdings: the visitor's own pieces, and how many others here hold if told. */
    holding: fields(
      {
        pieces: list(fields({ id: string, name: string, private: yes }, { description: string })),
      },
      { others: list(fields({ id: string, name: string, count: nonNegativeInteger })) },
    ),
    /** Only on an examination sent to act: what that look, touch, smell or listen told. */
    observation: string,
    /** In a lit place of a game with fastenings: what fastens each exit or thing in view. */
    fastenings: list(
      fields({
        target: string,
        kind: string,
        condition: choice("fastened", "open", "broken", "braced"),
        words: string,
      }),
    ),
    /** In a lit place of an ordinary game: a forced fastening here, and prints in soft ground. */
    traces: list(fields({ kind: choice("forced", "prints"), text: string })),
    changes: list(
      fields(
        {
          kind: sound,
          text: string,
          cause: nonNegativeInteger,
          act: choice(...actions),
          position: nonNegativeInteger,
        },
        { sound: string, exit: string, distanceM: positiveInteger },
      ),
    ),
    /** The sound changes others' actions made the visitor hear since their own last action. */
    heardSince: list(
      fields(
        { kind: sound, text: string, cause: nonNegativeInteger, position: nonNegativeInteger },
        { act: choice(...actions), sound: string, exit: string, distanceM: positiveInteger },
      ),
    ),
  },
);
export type PrivateGameAnswer = ReturnType<typeof decodePrivateGameAnswer>;

export const decodePrivateGameStart = fields(
  {
    answer: decodePrivateGameAnswer,
    identity: fields({ issuer: string, subject: string }),
  },
  {
    ...assisted,
    token: string,
    opening: string,
    goal: string,
    howTo: string,
    suggestions: list(observation),
  },
);
export type PrivateGameStart = ReturnType<typeof decodePrivateGameStart>;

/** A pass to the world's shared space: `token` plays the same visitor there, in `scope`. */
const sharedCarryOn = fields({
  token: string,
  scope: decodeBrowserScope,
  narrator: nullable(decodeNarrator),
});
/** What a pass answers: a game's has `answer`, the shared space's has `scope`; both a new `token`. */
export function decodePrivateGameCarryOn(value: unknown, path = "privateGame") {
  if ("scope" in record(value, path)) return sharedCarryOn(value, path);
  const start = decodePrivateGameStart(value, path);
  return { ...start, token: string(start.token, `${path}.token`) };
}
export type PrivateGameCarryOn = ReturnType<typeof decodePrivateGameCarryOn>;

function costQuantity(value: unknown, path: string) {
  if (typeof value !== "string") return nonNegativeInteger(value, path);
  if (!/^[1-9]\d*$/u.test(value) || Number.isSafeInteger(Number(value)))
    throw new ContractDecodeError(path, "expected decimal integer above the safe range");
  return value;
}

export const decodePrivateGameSummary = fields({
  gameId: string,
  startedAtMs: nonNegativeInteger,
  lastActiveAtMs: nonNegativeInteger,
  turn: nonNegativeInteger,
  status: choice("playing", "won", "ended"),
  playerPseudonym: string,
  cost: fields({ knownCostMicrousd: costQuantity, unknownCalls: costQuantity }),
});
export type PrivateGameSummary = ReturnType<typeof decodePrivateGameSummary>;

export const decodePrivateGameList = fields({
  games: list(decodePrivateGameSummary),
  nextCursor: (v: unknown, p: string) => (v === null ? null : string(v, p)),
});
export type PrivateGameList = ReturnType<typeof decodePrivateGameList>;

export interface PrivateGameListOptions {
  readonly cursor?: string;
  readonly limit?: number;
}

function nullable<T>(decode: Decode<T>): Decode<T | null> {
  return (v, p) => (v === null ? null : decode(v, p));
}

function amount(value: unknown, path: string) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    throw new ContractDecodeError(path, "expected a non-negative finite number");
  return value;
}

function positiveInteger(value: unknown, path: string) {
  const n = nonNegativeInteger(value, path);
  if (!n) throw new ContractDecodeError(path, "expected a positive integer");
  return n;
}

function words(value: unknown, path: string) {
  return value === "" ? value : string(value, path);
}

export const decodePrivateGameCallNote = fields({
  tool: string,
  app: string,
  version: string,
  words,
});
export type PrivateGameCallNote = ReturnType<typeof decodePrivateGameCallNote>;

const modelMetrics = {
  feature: string,
  requestedModel: string,
  servedModel: string,
  inputTokens: nonNegativeInteger,
  outputTokens: nonNegativeInteger,
  costUsd: nullable(amount),
  latencyMs: amount,
  firstTextMs: nullable(amount),
};
export const decodePrivateGameModelCall = fields({ ...modelMetrics, callId: string });
export type PrivateGameModelCallRecord = ReturnType<typeof decodePrivateGameModelCall>;

const modelCalls = list(
  fields({
    ...modelMetrics,
    input: fields({ privacyClass: choice("conversation", "private_cognition"), text: string }),
  }),
);
export const decodePrivateGameCallCompletion = fields(
  { answerBytes: nonNegativeInteger, elapsedMs: amount },
  { modelCalls },
);
export type PrivateGameCallCompletion = ReturnType<typeof decodePrivateGameCallCompletion>;

export const decodePrivateGameCallReceipt = fields({ sequence: positiveInteger });
export type PrivateGameCallReceipt = ReturnType<typeof decodePrivateGameCallReceipt>;

export const decodePrivateGameCall = fields({
  sequence: positiveInteger,
  tool: string,
  app: nullable(string),
  version: nullable(string),
  words: nullable(words),
  wordLength: nullable(nonNegativeInteger),
  outcome: string,
  commandId: nullable(string),
  journalPosition: nullable(positiveInteger),
  points: list(string),
  rule: nullable(string),
  traceId: string,
  answerBytes: nullable(nonNegativeInteger),
  elapsedMs: nullable(amount),
  modelCalls: list(decodePrivateGameModelCall),
});
export type PrivateGameCall = ReturnType<typeof decodePrivateGameCall>;

export const decodePrivateGameCalls = fields({ calls: list(decodePrivateGameCall) });
export type PrivateGameCalls = ReturnType<typeof decodePrivateGameCalls>;
export const decodePrivateGameCallsOptions = fields(
  {},
  { after: nonNegativeInteger, limit: nonNegativeInteger },
);
export type PrivateGameCallsOptions = ReturnType<typeof decodePrivateGameCallsOptions>;

export interface PrivateGamePlayerOptions extends TraceOptions {
  readonly call?: PrivateGameCallNote;
}

/**
 * `name` is how other visitors see you; one matching a place, thing or person is refused. A game
 * whose bodies can be harmed needs `agree: ["harm"]`, else it refuses `harm-not-agreed`.
 */
export interface PrivateGameStartOptions extends PrivateGamePlayerOptions {
  readonly name?: string;
  readonly agree?: readonly "harm"[];
}

function coming(options: PrivateGameStartOptions | undefined) {
  const { name, agree } = options ?? {};
  return {
    ...(name !== undefined && { name: string(name, "name") }),
    ...(agree !== undefined && { agree: list(choice("harm"))(agree, "agree") }),
  };
}

/** One change in a thing's history: `cause` is the act's position in the reader's own journal. */
const thingChange = fields(
  {
    thing: string,
    cause: positiveInteger,
    act: string,
    how: choice("blow", "fall", "load", "wear", "mend", "restore", "fire", "collapse"),
    to: string,
  },
  {
    // Missing only for a fire no visitor set, and what it brought down.
    by: string,
    from: string,
    pieces: list(string),
    spilled: list(string),
    used: string,
    // In a collapse: the change before this one; for a fallen part, where it came to rest.
    after: string,
    on: string,
    place: string,
  },
);
/** What the reader may know of a thing's changes, and the condition it shows them now. */
export const decodePrivateGameThingHistory = fields(
  { changes: list(thingChange) },
  { ...assisted, shows: string },
);
export type PrivateGameThingHistory = ReturnType<typeof decodePrivateGameThingHistory>;

/** One step behind a thing, as the reader perceived it; `missed` tells nothing of the step. */
function whyStep(value: unknown, path: string) {
  const kind = literal(record(value, path).kind, ["missed", "change", "now"], path);
  switch (kind) {
    case "missed":
      return fields({ kind: choice(kind) })(value, path);
    case "change":
      return fields({
        kind: choice(kind),
        before: string,
        act: string,
        outcome: string,
        thing: string,
        things: list(string),
        people: list(string),
      })(value, path);
    case "now":
      return fields({ kind: choice(kind), text: string, thing: string })(value, path);
  }
}
/** The recorded causes behind a thing, oldest first; draw it with `whyPanels`. */
export const decodePrivateGameWhyChain = fields(
  { gameId: string, guestId: string, thing: string, steps: list(whyStep) },
  assisted,
);
export type PrivateGameWhyChain = ReturnType<typeof decodePrivateGameWhyChain>;

export const decodePrivateGameInvitation = fields({ invitation: string, expiresAt: string });
export type PrivateGameInvitation = ReturnType<typeof decodePrivateGameInvitation>;
export const decodePrivateGameWithdrawal = fields({ withdrawn: yes });
export type PrivateGameWithdrawal = ReturnType<typeof decodePrivateGameWithdrawal>;
export const decodePrivateGamePass = fields({ pass: string, expiresAt: string });
export type PrivateGamePass = ReturnType<typeof decodePrivateGamePass>;
export const decodePrivateGameLeave = fields({ left: yes });
export type PrivateGameLeave = ReturnType<typeof decodePrivateGameLeave>;
export const decodePrivateGameRemoval = fields({ removed: yes });
export type PrivateGameRemoval = ReturnType<typeof decodePrivateGameRemoval>;

type PlayerResult<T> = Traced<T & { readonly callSequence?: number }>;

function callHeader(note: PrivateGameCallNote) {
  const bytes = new TextEncoder().encode(JSON.stringify(decodePrivateGameCallNote(note)));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

export const decodePrivateGameScore = fields(score, scoreDetails);
export type PrivateGameScore = ReturnType<typeof decodePrivateGameScore>;
const explanation = coded(fields(refusalFields, { rule: string }), ...refusalCodes);
export const decodePrivateGameWhy = fields(
  {
    refusal: (value: unknown, path: string) => (value === null ? null : explanation(value, path)),
  },
  assisted,
);
export type PrivateGameWhy = ReturnType<typeof decodePrivateGameWhy>;

const factKind = choice(
  "sensed",
  "moved",
  "pickup",
  "drop",
  "put",
  "use",
  "sound-stopped",
  "sound-returned",
  "skill",
);
function fact(value: unknown, path: string) {
  const kind = factKind(record(value, path).kind, path);
  switch (kind) {
    case "sensed":
      return fields({ kind: choice(kind), sense })(value, path);
    case "moved":
      return fields({ kind: choice(kind), spaceId: string })(value, path);
    case "pickup":
    case "drop":
      return fields({ kind: choice(kind), objectId: string })(value, path);
    case "put":
      return fields({ kind: choice(kind), objectId: string, containerId: string })(value, path);
    case "use":
      return fields({ kind: choice(kind), targetId: string, use })(value, path);
    case "sound-stopped":
    case "sound-returned":
      return fields({ kind: sound })(value, path);
    case "skill":
      return fields({ kind: choice(kind), test: string, result: skill.result })(value, path);
  }
}
const point = { cause: nonNegativeInteger };
const award = { id: string };
function scorePoint(value: unknown, path: string) {
  if ("cost" in record(value, path))
    return fields({
      cause: positiveInteger,
      cost: nonNegativeInteger,
      event: fields({ kind: choice("hint") }),
    })(value, path);
  if ("id" in record(value, path)) return fields({ ...point, ...award, event: fact })(value, path);
  return fields({ ...point, event: fields({ kind: factKind }) })(value, path);
}
export const decodePrivateGameWhyScore = fields(
  {
    points: list(scorePoint),
  },
  assisted,
);
export type PrivateGameWhyScore = ReturnType<typeof decodePrivateGameWhyScore>;

const visit = { place: string };
/** In a game that allows harm: what the visitor agreed to on coming in. */
const agreed = list(choice("harm"));
/** In a game someone joined: the guest whose request it was. */
const by = { by: string };
function entry(value: unknown, path: string) {
  const kind = literal(
    record(value, path).kind,
    [
      "started",
      "joined",
      "won",
      "action",
      "hearing",
      "perception",
      "point",
      "undo",
      "start-over",
      "hint-request",
      "hint",
      "left",
      "recalled",
      "warned",
      "withdrawn",
    ],
    path,
  );
  switch (kind) {
    case "started":
      return fields({ kind: choice(kind), ...player }, { ...visit, name: string, agreed })(
        value,
        path,
      );
    case "joined":
      return fields({ kind: choice(kind), guestId: string }, { ...visit, name: string, agreed })(
        value,
        path,
      );
    case "won":
      return fields(
        { kind: choice(kind), cause: nonNegativeInteger, text: string },
        { for: string },
      )(value, path);
    case "recalled":
      return fields({ kind: choice(kind), cause: nonNegativeInteger, text: string })(value, path);
    // A brought photo or recording was deleted, by whoever brought it, the world's owner or the
    // media desk that kept its file.
    case "withdrawn":
      return fields(
        { kind: choice(kind), objectId: string, by: choice("bringer", "owner", "desk") },
        visit,
      )(value, path);
    // A visitor left, or the leading visitor `by` removed them.
    case "left":
      return fields({ kind: choice(kind), guestId: string }, { ...visit, ...by })(value, path);
    case "action": {
      const result = fields(
        { kind: choice(kind), action: journaledAction },
        { ...visit, ruling: decodeRefereeRuling, skill: fields(skill), ...by },
      )(value, path);
      if (result.ruling && result.action.kind !== "referee")
        throw new ContractDecodeError(
          `${path}.ruling`,
          "expected a ruling only on a referee action",
        );
      return result;
    }
    // The visitor was warned this act would bring parts down; repeated next, it goes ahead.
    case "warned":
      return fields({ kind: choice(kind), action: journaledAction }, visit)(value, path);
    case "hearing":
      return fields({ kind: choice(kind), cause: nonNegativeInteger, text: string, change: sound })(
        value,
        path,
      );
    case "perception":
      return fields({
        kind: choice(kind),
        cause: nonNegativeInteger,
        perception: decodePrivateGamePerception,
      })(value, path);
    case "hint-request":
      return fields({ kind: choice(kind) }, by)(value, path);
    case "hint":
      return fields({
        kind: choice(kind),
        cause: positiveInteger,
        level: hintLevel,
        cost: nonNegativeInteger,
        text: string,
      })(value, path);
    case "point":
      return fields({ kind: choice(kind), ...point }, { ...award, ...by })(value, path);
    case "undo":
      return fields(
        {
          kind: choice(kind),
          action: (v: unknown, p: string) => (v === null ? null : nonNegativeInteger(v, p)),
        },
        visit,
      )(value, path);
    case "start-over":
      return fields({ kind: choice(kind) }, visit)(value, path);
  }
}
export const decodePrivateGameJournal = fields(
  {
    journal: list(entry),
    refusals: list(explanation),
  },
  assisted,
);
/** The recorded character choices behind the action at a cause position. */
export const decodePrivateGameDecisions = fields({ explanations: list(string) }, assisted);
export type PrivateGameDecisions = ReturnType<typeof decodePrivateGameDecisions>;
export const decodePrivateGameEventWhy = fields({ event: entry }, { ...assisted, cause: entry });
export type PrivateGameEventWhy = ReturnType<typeof decodePrivateGameEventWhy>;
export type PrivateGameJournal = ReturnType<typeof decodePrivateGameJournal>;

const inspectPath = "/v1/runtime/runs/inspect";
/** A private inspection selects exactly one call in the game. */
export function decodePrivateGamePrompt(value: unknown, path = "privateGame") {
  const { entry, runs } = decodeRunWalk(value);
  const [run] = runs;
  if (
    !("runId" in entry) ||
    runs.length !== 1 ||
    !run?.prompt ||
    run.activation !== "private_game_call" ||
    run.runId !== entry.runId ||
    entry.runId !== `private:${run.sessionId}:${run.prompt.artifactId}` ||
    run.wordLength === undefined ||
    run.withheldReason === undefined
  )
    throw new ContractDecodeError(path, "expected one run for the selected call");
  if ((run.prompt.text === null) !== (run.withheldReason !== null))
    throw new ContractDecodeError(path, "expected a reason only for withheld content");
  return { entry, runs: [run] } as const;
}
export type PrivateGamePrompt = ReturnType<typeof decodePrivateGamePrompt>;

function gamePath(gameId: string) {
  if (gameId === "." || gameId === "..")
    throw new ContractDecodeError("gameId", "invalid path segment");
  return `/${encodeURIComponent(string(gameId, "gameId"))}`;
}

export class PrivateGameClient {
  constructor(
    readonly origin: string,
    private readonly fetch?: typeof globalThis.fetch,
  ) {}

  private request<T extends object>(
    options: PrivateGamePlayerOptions | undefined,
    path: string,
    token: string | undefined,
    decode: Decode<T>,
    method = "GET",
    body?: object,
    signal?: AbortSignal,
  ): Traced<T> {
    return traced(
      options,
      async (send) => {
        const route = path === inspectPath ? path : `/v1/private-games${path}`;
        const response = await send(new URL(route, this.origin), {
          method,
          ...(signal && { signal }),
          headers: {
            ...(token !== undefined ? { authorization: `Bearer ${string(token, "token")}` } : {}),
            ...(options?.call !== undefined ? { "Clockgrove-Call": callHeader(options.call) } : {}),
            ...(body ? { "content-type": "application/json" } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        const sequence = response.headers.get("Clockgrove-Call-Sequence");
        if (!response.ok) {
          const refusal = await refusalFrom(response);
          const value = Number(sequence);
          if (Number.isSafeInteger(value) && value > 0)
            Object.defineProperty(refusal, "callSequence", { value });
          throw refusal;
        }
        const result = decode(await response.json(), "privateGame");
        if (sequence !== null)
          Object.defineProperty(result, "callSequence", {
            value: positiveInteger(Number(sequence), "Clockgrove-Call-Sequence"),
          });
        return result;
      },
      this.fetch,
    );
  }

  /** Read the current answer with its files, discover forms or collect a pending play. */
  readTurnMedia(
    gameId: string,
    token: string,
    request: TurnMediaRequest,
    options?: PrivateGamePlayerOptions & { readonly signal?: AbortSignal },
  ) {
    return this.request(
      options,
      `${gamePath(gameId)}/media/turn`,
      token,
      turnDecoder(request, decodePrivateGameAnswer),
      "POST",
      turnRequest(request),
      options?.signal,
    );
  }

  /** The media this player and app may present. */
  readSettings(
    gameId: string,
    token: string,
    presentation: MediaPresentation = {},
    options?: PrivateGamePlayerOptions,
  ) {
    return this.request(
      options,
      `${gamePath(gameId)}/media/settings`,
      token,
      fields({ media: decodeMediaEntitlements }, { forms: decodeClientForms }),
      "POST",
      { version: 1, ...presentation },
    );
  }

  /** Read one model request under the linked owner's content ceiling. */
  inspectPrompt(
    scope: BrowserScope,
    gameId: string,
    callId: string,
    credential: string,
    options?: TraceOptions,
  ): Traced<PrivateGamePrompt> {
    const runId = `private:${string(gameId, "gameId")}:${string(callId, "callId")}`;
    return this.request(
      options,
      inspectPath,
      credential,
      (value, path) => {
        const result = decodePrivateGamePrompt(value, path);
        if (result.entry.runId !== runId)
          throw new ContractDecodeError(path, "unexpected private call");
        return result;
      },
      "POST",
      { version: 1, ...decodeBrowserScope(scope), runId },
    );
  }

  list(
    token: string,
    { cursor, limit }: PrivateGameListOptions = {},
    options?: TraceOptions,
  ): Traced<PrivateGameList> {
    const params = new URLSearchParams();
    if (cursor !== undefined) params.set("cursor", string(cursor, "cursor"));
    if (limit !== undefined) params.set("limit", String(nonNegativeInteger(limit, "limit")));
    return this.request(options, params.size ? `?${params}` : "", token, decodePrivateGameList);
  }
  recordCall(
    gameId: string,
    token: string,
    note: PrivateGameCallNote,
    options?: TraceOptions,
  ): Traced<PrivateGameCallReceipt> {
    return this.request(
      { ...options, call: note },
      `${gamePath(gameId)}/calls`,
      token,
      decodePrivateGameCallReceipt,
      "POST",
      {},
    );
  }

  completeCall(
    gameId: string,
    token: string,
    sequence: number,
    completion: PrivateGameCallCompletion,
    options?: TraceOptions,
  ): Traced<PrivateGameCallReceipt> {
    return this.request(
      options,
      `${gamePath(gameId)}/calls/${positiveInteger(sequence, "sequence")}/complete`,
      token,
      decodePrivateGameCallReceipt,
      "POST",
      decodePrivateGameCallCompletion(completion),
    );
  }

  calls(
    gameId: string,
    token: string,
    page: PrivateGameCallsOptions = {},
    options?: TraceOptions,
  ): Traced<PrivateGameCalls> {
    const { after, limit } = decodePrivateGameCallsOptions(page);
    const params = new URLSearchParams();
    if (after !== undefined) params.set("after", String(after));
    if (limit !== undefined) params.set("limit", String(limit));
    return this.request(
      options,
      `${gamePath(gameId)}/calls${params.size ? `?${params}` : ""}`,
      token,
      decodePrivateGameCalls,
    );
  }

  start(token?: string, options?: PrivateGameStartOptions): PlayerResult<PrivateGameStart> {
    const body = coming(options);
    return this.request(
      options,
      "",
      token,
      decodePrivateGameStart,
      "POST",
      Object.keys(body).length ? body : undefined,
    );
  }
  /** Join through an invitation; without `token` the answer carries a new guest token. */
  join(
    invitation: string,
    token?: string,
    options?: PrivateGameStartOptions,
  ): PlayerResult<PrivateGameStart> {
    return this.request(options, "/join", token, decodePrivateGameStart, "POST", {
      invitation: string(invitation, "invitation"),
      ...coming(options),
    });
  }
  /**
   * Only the visitor who leads the game may invite: its starter, and once the starter leaves,
   * whoever joined first among those still in it. Each invitation admits one visitor until
   * `expiresAt`.
   */
  invite(
    gameId: string,
    token: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameInvitation> {
    return this.request(
      options,
      `${gamePath(gameId)}/invitations`,
      token,
      decodePrivateGameInvitation,
      "POST",
      {},
    );
  }
  withdrawInvitation(
    gameId: string,
    token: string,
    invitation: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameWithdrawal> {
    return this.request(
      options,
      `${gamePath(gameId)}/invitations/withdraw`,
      token,
      decodePrivateGameWithdrawal,
      "POST",
      { invitation: string(invitation, "invitation") },
    );
  }
  /**
   * Ask for a pass: a few words that let the guest `token` names go on from another app, once,
   * until `expiresAt`, in this game or, with `gameId` undefined, in the world's shared space. Show
   * them to that player alone; a new pass replaces the last.
   */
  pass(
    gameId: string | undefined,
    token: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGamePass> {
    return this.request(options, "/passes", token, decodePrivateGamePass, "POST", {
      ...(gameId !== undefined && { gameId: string(gameId, "gameId") }),
    });
  }
  /**
   * Go on where a pass leads, a game or the shared space, as the visitor who asked for it, with a
   * new guest token. Theirs from the other app keeps working unless `endOld`.
   */
  carryOn(
    pass: string,
    { endOld, ...options }: PrivateGamePlayerOptions & { readonly endOld?: boolean } = {},
  ): PlayerResult<PrivateGameCarryOn> {
    return this.request(options, "/carry-on", undefined, decodePrivateGameCarryOn, "POST", {
      pass: string(pass, "pass"),
      ...(endOld !== undefined && { endOld }),
    });
  }
  /**
   * Leave a game others joined: what the visitor held lies where they stood, the game goes on and
   * `token` reaches it no more. The only visitor present is refused `last-visitor`.
   */
  leave(
    gameId: string,
    token: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameLeave> {
    return this.request(
      options,
      `${gamePath(gameId)}/leave`,
      token,
      decodePrivateGameLeave,
      "POST",
      {},
    );
  }
  /**
   * The leading visitor removes another, named by their `personId` in look's people; it works as
   * their leaving.
   */
  remove(
    gameId: string,
    token: string,
    personId: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameRemoval> {
    return this.request(
      options,
      `${gamePath(gameId)}/remove`,
      token,
      decodePrivateGameRemoval,
      "POST",
      { personId: string(personId, "personId") },
    );
  }
  /**
   * Copy a recorded game through journal `position` (1 selects `started`) with the world
   * owner's bearer token. The answer is a guest start: play the copy with its token. A game whose
   * bodies can be harmed needs the copier's own `agree: ["harm"]`.
   */
  copy(
    gameId: string,
    ownerToken: string,
    position: number,
    options?: PrivateGamePlayerOptions & Pick<PrivateGameStartOptions, "agree">,
  ): PlayerResult<PrivateGameStart> {
    const { agree } = coming(options);
    return this.request(
      options,
      `${gamePath(gameId)}/copy`,
      ownerToken,
      decodePrivateGameStart,
      "POST",
      { position: positiveInteger(position, "position"), ...(agree && { agree }) },
    );
  }
  act(
    gameId: string,
    token: string,
    action: PrivateGameAction,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameAnswer> {
    return this.request(
      options,
      `${gamePath(gameId)}/act`,
      token,
      decodePrivateGameAnswer,
      "POST",
      decodePrivateGameAction(action),
    );
  }
  current(
    gameId: string,
    token: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameAnswer> {
    return this.request(options, gamePath(gameId), token, decodePrivateGameAnswer);
  }
  /**
   * The changes to the thing `thing` (a pack id) and to what it came from, or with none every
   * change, as far as the caller may know them, and what the thing shows them now.
   */
  thingHistory(
    gameId: string,
    token: string,
    thing?: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameThingHistory> {
    const params = new URLSearchParams();
    if (thing !== undefined) params.set("thing", text(thing, "thing"));
    return this.request(
      options,
      `${gamePath(gameId)}/history${params.size ? `?${params}` : ""}`,
      token,
      decodePrivateGameThingHistory,
    );
  }
  why(
    gameId: string,
    token: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameWhy> {
    return this.request(options, `${gamePath(gameId)}/why`, token, decodePrivateGameWhy);
  }
  /** Perception entries after journal position `after`, waiting up to `waitMs` for the next one. */
  perceptions(
    gameId: string,
    token: string,
    { after, waitMs }: PrivateGamePerceptionsOptions = {},
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGamePerceptions> {
    const params = new URLSearchParams();
    if (after !== undefined) params.set("after", String(nonNegativeInteger(after, "after")));
    if (waitMs !== undefined) {
      if (nonNegativeInteger(waitMs, "waitMs") > 30_000)
        throw new ContractDecodeError("waitMs", "expected at most 30000");
      params.set("waitMs", String(waitMs));
    }
    return this.request(
      options,
      `${gamePath(gameId)}/perceptions${params.size ? `?${params}` : ""}`,
      token,
      decodePrivateGamePerceptions,
    );
  }
  whyEvent(
    gameId: string,
    token: string,
    position: number,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameEventWhy> {
    return this.request(
      options,
      `${gamePath(gameId)}/why?event=${nonNegativeInteger(position, "position")}`,
      token,
      decodePrivateGameEventWhy,
    );
  }
  /**
   * The causes behind `thing`, an id the caller's answer shows or the pack id of a thing they saw
   * change. A step they did not perceive is `missed`, whoever told them of it.
   */
  whyChain(
    gameId: string,
    token: string,
    thing: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameWhyChain> {
    return this.request(
      options,
      `${gamePath(gameId)}/why?${new URLSearchParams({ chain: text(thing, "thing") })}`,
      token,
      decodePrivateGameWhyChain,
    );
  }
  /** Why the characters acted as they did for the action at `cause`, a perception's cause. */
  whyDecisions(
    gameId: string,
    token: string,
    cause: number,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameDecisions> {
    return this.request(
      options,
      `${gamePath(gameId)}/why?decisions=${nonNegativeInteger(cause, "cause")}`,
      token,
      decodePrivateGameDecisions,
    );
  }
  whyRefusal(
    gameId: string,
    token: string,
    position: number,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameWhy> {
    return this.request(
      options,
      `${gamePath(gameId)}/why?refusal=${nonNegativeInteger(position, "position")}`,
      token,
      decodePrivateGameWhy,
    );
  }
  score(
    gameId: string,
    token: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameScore> {
    return this.request(options, `${gamePath(gameId)}/score`, token, decodePrivateGameScore);
  }
  whyScore(
    gameId: string,
    token: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameWhyScore> {
    return this.request(options, `${gamePath(gameId)}/why-score`, token, decodePrivateGameWhyScore);
  }
  setAssists(
    gameId: string,
    token: string,
    enabled: boolean,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameAssists> {
    return this.request(
      options,
      `${gamePath(gameId)}/assists`,
      token,
      decodePrivateGameAssists,
      "POST",
      { enabled: flag(enabled, "enabled") },
    );
  }
  wayBack(
    gameId: string,
    token: string,
    place: string,
    options?: PrivateGamePlayerOptions & { readonly occurrence?: number },
  ): PlayerResult<PrivateGameWayBack> {
    const params = new URLSearchParams({ place: string(place, "place") });
    if (options?.occurrence !== undefined)
      params.set("occurrence", String(positiveInteger(options.occurrence, "occurrence")));
    return this.request(
      options,
      `${gamePath(gameId)}/way-back?${params}`,
      token,
      decodePrivateGameWayBack,
    );
  }
  availableActions(
    gameId: string,
    token: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameActions> {
    return this.request(options, `${gamePath(gameId)}/actions`, token, decodePrivateGameActions);
  }
  hint(
    gameId: string,
    token: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameHint> {
    return this.request(
      options,
      `${gamePath(gameId)}/hint`,
      token,
      decodePrivateGameHint,
      "POST",
      {},
    );
  }
  journal(
    gameId: string,
    token: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameJournal> {
    return this.request(options, `${gamePath(gameId)}/journal`, token, decodePrivateGameJournal);
  }
  undo(
    gameId: string,
    token: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameAnswer> {
    return this.request(
      options,
      `${gamePath(gameId)}/undo`,
      token,
      decodePrivateGameAnswer,
      "POST",
    );
  }
  startOver(
    gameId: string,
    token: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameAnswer> {
    return this.request(
      options,
      `${gamePath(gameId)}/start-over`,
      token,
      decodePrivateGameAnswer,
      "POST",
    );
  }
  restart(
    gameId: string,
    token: string,
    options?: PrivateGamePlayerOptions,
  ): PlayerResult<PrivateGameAnswer> {
    return this.request(
      options,
      `${gamePath(gameId)}/restart`,
      token,
      decodePrivateGameAnswer,
      "POST",
    );
  }
}
