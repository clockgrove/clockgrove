import {
  ContractDecodeError,
  decodeNarrator,
  integer,
  literal,
  nonNegativeInteger,
  record,
  string,
} from "@clockgrove/contracts/client";
import { choice, coded, fieldsAt, list, yes } from "./decode.js";
import {
  decodeAbilities,
  decodeHeardSound,
  decodePrivateGameLight,
  decodeTurnPerson,
  decodeVisibleFacts,
  positiveInteger,
  reading,
} from "./perceived.js";

import { actions, fact, normalizedAction, skill, sound, text } from "./turn-actions.js";

export {
  decodeHeardSound,
  decodeMixDistance,
  decodePrivateGameLight,
  decodeTurnPerson,
  type HeardSound,
  type PrivateGameLight,
  type TurnPerson,
} from "./perceived.js";

const fields = fieldsAt("answer");

export const REFEREE_REFUSAL_CODES = [
  "no-effect",
  "referee-off",
  "referee-budget",
  "referee-unavailable",
] as const;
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
export const refusalCodes = [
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
  ...REFEREE_REFUSAL_CODES,
] as const;
export const refusalFields = { code: string, reason: string };
/** A code newer than this client decodes with its reason, marked `unknownCode: true`. */
export const refusal = coded(fields(refusalFields), ...refusalCodes);
export const assisted = {
  assists(value: unknown, path: string): true {
    if (value !== true) throw new ContractDecodeError(path, "expected true");
    return value;
  },
};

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
            destinationProper: yes,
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

export const decodeTurnSpeech = fields({ speaker: decodeTurnPerson, text: string });
export type TurnSpeech = ReturnType<typeof decodeTurnSpeech>;

export const medium = choice("photograph", "recording", "film");
/**
 * A brought photo's or recording's random id in the world, and its words while the world keeps them;
 * or the words and asset the pack's author gave their own.
 */
export const shownMedia = { mediaId: string, words: string, assetId: string };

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
export const player = { gameId: string, guestId: string };
export const score = { score: integer };
export const scoreDetails = { ...assisted, maximumScore: positiveInteger, rank: string };
const readAnswer = fields(
  {
    ...player,
    ...score,
    turn: nonNegativeInteger,
    outcome: choice("playing", "won"),
    look,
    light: choice("daylight", "lantern", "ambient", "illuminated", "dark"),
    inventory: list(
      fields({ id: string, name: string, description: string }, { lit: boolean, ...reading }),
    ),
    people: list(decodeTurnPerson),
  },
  {
    ...scoreDetails,
    living: yes,
    visibleFacts: decodeVisibleFacts,
    abilities: decodeAbilities,
    lightWords: string,
    /**
     * In a private game: how many times the visitor has changed place so far. Equal in two answers,
     * they were given in the same place, though the dark names none.
     */
    moves: nonNegativeInteger,
    performed: decodePerformed,
    speech: list(decodeTurnSpeech),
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
          person: decodeTurnPerson,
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
export function decodeTurnAnswer(value: unknown, path = "answer") {
  const answer = readAnswer(value, path);
  if (answer.living) {
    literal(answer.light, ["ambient", "illuminated", "dark"], `${path}.light`);
  } else {
    decodePrivateGameLight(answer.light, `${path}.light`);
    if (answer.visibleFacts || answer.lightWords !== undefined)
      throw new ContractDecodeError(path, "expected a living answer");
  }
  return answer;
}
export type TurnAnswer = ReturnType<typeof decodeTurnAnswer>;
