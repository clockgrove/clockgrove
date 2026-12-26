import type { Narrator } from "@clockgrove/contracts";
import { nameReading } from "@clockgrove/kernel";
import type {
  createPrivateGameWorld,
  GameAction,
  GameAnswer,
  GameEvent,
  PrivateGameFeedPerception,
  PrivateGamePerception,
} from "@clockgrove/simulator";

type Game = ReturnType<ReturnType<typeof createPrivateGameWorld>["resume"]>;

const disclosure = { voiceMode: "interpreted", text: "AI decision" } as const;

/** What a player reads for an action the world could not rule on; operators keep the engine's reason. */
const refereeWords: Readonly<Record<string, string>> = {
  "referee-off":
    "Free-form words are switched off in this world. Named actions still work; try one of the actions look lists.",
  "referee-budget":
    "This world has spent what it allows for free-form words for now. Named actions still work; try one of the actions look lists.",
  "referee-unavailable":
    "That couldn't be worked out just now. Try again, or try one of the actions look lists.",
};

export function refereeWord(code: unknown) {
  return typeof code === "string" && Object.hasOwn(refereeWords, code)
    ? refereeWords[code]
    : undefined;
}

type PlayerAnswer = {
  [K in Exclude<
    keyof GameAnswer,
    | "look"
    | "performed"
    | "moves"
    | "speech"
    | "lightLeft"
    | "ruling"
    | "facts"
    | "knowHow"
    | "tiredness"
    | "hurt"
    | "fastenings"
    | "traces"
    | "load"
    | "skill"
    | "together"
    | "holding"
    | "heardSince"
    | "media"
  >]: GameAnswer[K];
} & {
  moves?: number;
  performed?: NonNullable<GameAnswer["performed"]>;
  lightLeft?: NonNullable<GameAnswer["lightLeft"]>;
  speech?: NonNullable<GameAnswer["speech"]>;
  facts?: NonNullable<GameAnswer["facts"]>;
  knowHow?: ReturnType<typeof knowHowRecord>[];
  tiredness?: NonNullable<GameAnswer["tiredness"]>;
  hurt?: NonNullable<GameAnswer["hurt"]>;
  fastenings?: NonNullable<GameAnswer["fastenings"]>;
  traces?: NonNullable<GameAnswer["traces"]>;
  load?: NonNullable<GameAnswer["load"]>;
  skill?: NonNullable<GameAnswer["skill"]>;
  together?: NonNullable<GameAnswer["together"]>;
  /** The player's own pieces, and what the pack lets them tell of the others'. */
  holding?: NonNullable<GameAnswer["holding"]>;
  /** The photograph, recording or film their act showed or played. */
  media?: NonNullable<GameAnswer["media"]>;
  /** The sound changes they heard since their own last action, by others' doing. */
  heardSince?: NonNullable<GameAnswer["heardSince"]>;
  narrator?: Narrator;
  ruling?: NonNullable<GameAnswer["ruling"]> & { disclosure: typeof disclosure };
  look:
    | Extract<GameAnswer["look"], { ok: false }>
    | {
        ok: true;
        name: string;
        proper?: true;
        article?: string;
        description: string;
        exits: { name: string }[];
        entities: Named[];
      };
};

/** A missing exit's reason may repeat the player's own operand, an id or any word; saved ones too. */
export const NO_EXIT_REASON = "There is no such exit here.";

export function playerRefusal({ code, reason }: NonNullable<GameAnswer["refusal"]>) {
  // Mobility appends the binding ID and version to the sentence, including in saved games.
  return {
    code,
    reason:
      refereeWord(code) ??
      (code === "no-exit"
        ? NO_EXIT_REASON
        : code === "policy-denied"
          ? reason.replace(/ here under .*/su, " here.")
          : reason),
  };
}

export function playerScore({ score, maximumScore, rank }: GameAnswer) {
  return { score, maximumScore, rank };
}

type Named = {
  id: string;
  name: string;
  proper?: true;
  article?: string;
  description: string;
  lit?: boolean;
  /** A thing in an open container: what holds it. */
  container?: { id: string; name: string; proper?: true; article?: string };
};

const named = <T extends Omit<Named, "lit">>(entry: T): Named & Pick<T, "id"> => ({
  id: entry.id,
  name: entry.name,
  ...nameReading(entry),
  description: entry.description,
  ...("lit" in entry && typeof entry.lit === "boolean" && { lit: entry.lit }),
  ...(entry.container && {
    container: {
      id: entry.container.id,
      name: entry.container.name,
      ...nameReading(entry.container),
    },
  }),
});

type KnowHowRecord = NonNullable<GameAnswer["knowHow"]>[number];
type Fact = NonNullable<Extract<KnowHowRecord["cause"], { kind: "worked-out" }>["by"]>;

/** A sound a deed was worked out by is named by its kind only, as a scored point's is. */
function knowHowRecord({ id, name, cause }: KnowHowRecord) {
  if (cause.kind !== "worked-out" || !cause.by) return { id, name, cause };
  const by:
    | Exclude<Fact, { soundId: string }>
    | { kind: Extract<Fact, { soundId: string }>["kind"] } =
    "soundId" in cause.by ? { kind: cause.by.kind } : cause.by;
  return { id, name, cause: { kind: cause.kind, by } };
}

export function playerAnswer(answer: GameAnswer, narrator?: Narrator): PlayerAnswer {
  const { look } = answer;
  return {
    ...(narrator === undefined ? {} : { narrator }),
    gameId: answer.gameId,
    guestId: answer.guestId,
    turn: answer.turn,
    ...(answer.performed && { performed: answer.performed }),
    ...(answer.moves === undefined ? {} : { moves: answer.moves }),
    ...playerScore(answer),
    outcome: answer.outcome,
    inventory: answer.inventory.map(named),
    sounds: answer.sounds,
    heard: answer.heard,
    changes: answer.changes,
    ...(answer.heardSince === undefined ? {} : { heardSince: answer.heardSince }),
    found: answer.found,
    explanations: answer.explanations,
    ...(answer.lightLeft === undefined ? {} : { lightLeft: answer.lightLeft }),
    refusal: answer.refusal && playerRefusal(answer.refusal),
    people: answer.people,
    ...(answer.speech === undefined ? {} : { speech: answer.speech }),
    ...(answer.ruling && { ruling: { ...answer.ruling, disclosure } }),
    ...(answer.facts === undefined ? {} : { facts: answer.facts }),
    ...(answer.knowHow === undefined ? {} : { knowHow: answer.knowHow.map(knowHowRecord) }),
    ...(answer.tiredness === undefined ? {} : { tiredness: answer.tiredness }),
    ...(answer.hurt === undefined ? {} : { hurt: answer.hurt }),
    ...(answer.fastenings === undefined ? {} : { fastenings: answer.fastenings }),
    ...(answer.traces === undefined ? {} : { traces: answer.traces }),
    ...(answer.load === undefined ? {} : { load: answer.load }),
    ...(answer.skill === undefined ? {} : { skill: answer.skill }),
    ...(answer.together === undefined ? {} : { together: answer.together }),
    ...(answer.holding === undefined ? {} : { holding: answer.holding }),
    ...(answer.media === undefined ? {} : { media: answer.media }),
    look: look.ok
      ? {
          ok: true,
          name: look.name,
          ...nameReading(look),
          description: look.description,
          exits: look.exits.map(({ name }) => ({ name })),
          entities: look.entities.map(named),
        }
      : look,
    light: answer.light,
  };
}

export function playerHint({ look, outcome }: PlayerAnswer) {
  const exit = look.ok && look.exits[0];
  return outcome === "playing" && exit ? { kind: "move", exit: exit.name } : null;
}

/** The redaction mark private-game-store.ts gives words beyond a conversation ceiling. */
const REDACTED = "redacted";

/** Hide what the player said or asked about from a viewer without conversation access. */
export function redactAction(action: GameAction): GameAction {
  if (action.kind === "say" || action.kind === "whisper") return { ...action, text: REDACTED };
  if (action.kind === "talk" && action.topic !== undefined) return { ...action, topic: REDACTED };
  // A referee action's free-text description is the player's words too, refused or ruled.
  if (action.kind === "referee") return { ...action, action: REDACTED };
  return action;
}

export function redactPerception(perception: PrivateGamePerception): PrivateGamePerception;
export function redactPerception(perception: PrivateGameFeedPerception): PrivateGameFeedPerception;
export function redactPerception(perception: PrivateGameFeedPerception) {
  // Without its id the host never adds a brought photo's or recording's words.
  if (perception.kind === "media") {
    const { mediaId: _mediaId, ...rest } = perception;
    return rest as PrivateGameFeedPerception;
  }
  return perception.kind === "speech" && perception.speaker.kind === "visitor"
    ? { ...perception, text: REDACTED }
    : perception;
}

export function redactJournal(journal: readonly GameEvent[]): GameEvent[] {
  return journal.map((entry) =>
    entry.kind === "action" || entry.kind === "warned"
      ? { ...entry, action: redactAction(entry.action) }
      : entry.kind === "perception"
        ? { ...entry, perception: redactPerception(entry.perception) }
        : entry,
  );
}

/** `conversation: false` redacts the player's own words, as the calls route does. */
export function gameJournal(game: Game, owner: boolean, conversation = true) {
  return game.history().map(({ entry: raw, place }) => {
    const entry = conversation ? raw : redactJournal([raw])[0]!;
    const { kind } = entry;
    switch (kind) {
      case "action": {
        const { action } = entry;
        // A test of skill's result shows whose word it was; the visitor's guest id stays private.
        if (entry.skill) {
          const { by: _by, ...skill } = entry.skill;
          return { kind, action, skill, place };
        }
        // What a reply drew on is kept for later prompts, not told: its words alone were said.
        if (action.kind === "talk" && action.reply?.recalled) {
          const { recalled: _recalled, ...reply } = action.reply;
          return { kind, action: { ...action, reply }, place };
        }
        if (action.kind !== "referee" || !entry.ruling) return { kind, action, place };
        // The journal keeps the model's proposal for replay; a reader sees only the ruling.
        const { ruling: _proposal, ...described } = action;
        return { kind, action: described, ruling: { ...entry.ruling, disclosure }, place };
      }
      // The act the visitor was warned would bring parts down.
      case "warned":
        return { kind, action: entry.action, place };
      case "hearing":
        return { kind, cause: entry.cause, text: entry.hearing.text, change: entry.hearing.kind };
      case "perception":
        return { kind, cause: entry.cause, perception: entry.perception };
      // The recorded spoiler verdict stays internal.
      case "hint-request":
        return { kind };
      case "hint":
        return { ...entry };
      case "won":
      case "recalled":
        return { kind, cause: entry.cause, text: entry.text };
      case "point":
        return owner ? entry : { kind, cause: entry.cause };
      // Whose thing it was stays private, as every guest id does.
      case "withdrawn":
        return { kind, objectId: entry.objectId, by: entry.by, place };
      case "started":
      case "joined":
      case "undo":
      case "start-over":
      case "left":
        return { ...entry, place };
    }
  });
}

export function scorePoints(game: Game, owner: boolean) {
  const awards = game.why().map(({ id, cause, event }) => {
    if (!owner) return { cause, event: { kind: event.kind } };
    return { id, cause, event: "soundId" in event ? { kind: event.kind } : event };
  });
  return [
    ...awards,
    ...game.hintCosts().map(({ cause, cost }) => ({ cause, cost, event: { kind: "hint" } })),
  ];
}
