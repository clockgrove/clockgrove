// A turn in the world's shared space as its visitor perceived it, from the reads the world answers
// them: their look after the turn, and what they perceived since the one before.
import {
  ContractDecodeError,
  decodeNarrator,
  heardDoor,
  integer,
  record,
  type ScenePerception,
  string,
  turnAct,
  turnNarrator,
} from "@clockgrove/contracts/client";
import { choice, type Decode, type Fields, fieldsAt, list, yes } from "./decode.js";
import {
  decodeHeardSound,
  decodeMixDistance,
  decodePrivateGamePerson,
  decodeVisibleFacts,
} from "./perceived.js";
import {
  decodeOutcome,
  type VisitorAction,
  type VisitorCommandResult,
} from "./visitor-commands.js";

const fields = fieldsAt("worldTurn");
const decodePerformed = fields({
  kind: choice(
    "move",
    "pickup",
    "put",
    "light",
    "extinguish",
    "drop",
    "fasten",
    "unfasten",
    "force",
    "bar",
  ),
  target: string,
});
const doorSound = fields(
  { kind: choice("fasten", "unfasten", "bar", "force", "door") },
  {
    target: string,
    effect: (value: unknown, path: string) => (value === null ? null : string(value, path)),
  },
);
const soundChange = choice("sound-stopped", "sound-returned");

/** Decodes the named fields and leaves out any other: a look carries more than a client needs. */
function known<T>(names: readonly string[], decode: Decode<T>): Decode<T> {
  return (value, path) => {
    const source = record(value, path);
    return decode(
      Object.fromEntries(names.filter((n) => n in source).map((n) => [n, source[n]])),
      path,
    );
  };
}
function lenient<R extends Fields, O extends Fields = Record<never, never>>(
  required: R,
  optional?: O,
) {
  return known(
    [...Object.keys(required), ...Object.keys(optional ?? {})],
    fields(required, optional),
  );
}

function flag(value: unknown, path: string) {
  if (typeof value !== "boolean") throw new ContractDecodeError(path, "expected a boolean");
  return value;
}
const reading = { proper: yes, article: string };
const look = lenient(
  {
    spaceId: string,
    name: string,
    description: string,
    /** Move by local name. Only known or signposted ways include to and destination. */
    exits: list(
      lenient(
        { name: string },
        { to: string, destination: string, destinationProper: yes, destinationArticle: string },
      ),
    ),
    entities: list(
      lenient(
        { id: string, name: string, description: string },
        { ...reading, lit: flag, container: lenient({ id: string, name: string }, reading) },
      ),
    ),
  },
  {
    ...reading,
    opening: string,
    narrator: decodeNarrator,
    moves: integer,
    made: list(lenient({ id: string, name: string, description: string })),
    light: choice("ambient", "illuminated", "dark"),
    lightWords: string,
    visibleFacts: decodeVisibleFacts,
    lightLeft: fields({ id: string, name: string, left: integer, capacity: integer }, reading),
    /** Public handles of visible flames, including lights in hand. */
    burning: list(string),
    load: lenient({ band: choice("easy", "heavy", "too-much"), words: string }),
    self: lenient({ wetness: integer, warm: flag, cold: flag }),
    fireCues: list(lenient({ cue: choice("firelight", "smoke", "crackling") }, { exit: string })),
    waterCues: list(lenient({ cue: choice("splashing"), exit: string })),
    elementFacts: list(
      lenient({
        subject: string,
        fact: string,
        words: string,
        senses: list(choice("sight", "touch", "smell", "hearing")),
        value: (value, path) =>
          typeof value === "number" ? integer(value, path) : string(value, path),
      }),
    ),
    elements: list(
      lenient({
        id: string,
        heat: choice("frozen", "cold", "warm", "hot", "burning", "charred"),
        wetness: choice("dry", "damp", "soaked"),
      }),
    ),
    /** The handles of what the visitor carries. */
    inventory: list(string),
    /** One row per possession, even when several share a handle. */
    carried: list(
      lenient({ id: string, name: string, description: string }, { ...reading, lit: flag }),
    ),
    abilities: lenient(
      { body: string, needs: flag },
      {
        hands: integer,
        strength: string,
        reach: string,
        senses: list(string),
        mends: list(string),
        tiredness: lenient({ limit: integer, restMs: integer }),
      },
    ),
    loadGrams: integer,
    holding: lenient(
      {
        pieces: list(lenient({ id: string, name: string, private: yes }, { description: string })),
      },
      { others: list(lenient({ id: string, name: string, count: integer })) },
    ),
    /** The visitors this player recognises. */
    people: list(known(["id", "name", "kind", "article", "proper"], decodePrivateGamePerson)),
    /** Whoever lives here and is in sight. The player can talk with all but the `silent`. */
    residents: list(
      lenient(
        { id: string, name: string, kind: choice("inhabitant") },
        { ...reading, silent: yes },
      ),
    ),
    enterable: list(string),
    sounds: list(string),
    withoutHearing: yes,
    /** Each of `sounds` by its description, with the exit a distant one comes through. */
    heard: list(decodeHeardSound),
    /** The visitor's acts that wait for an earlier one, and what came of those that waited. */
    acts: list(
      lenient(
        { commandId: string, act: string, status: choice("waiting", "committed", "refused") },
        {
          startsAt: string,
          performed: decodePerformed,
          /** Why one was refused: `reason` in the world's words, when it gives any. */
          code: string,
          reason: (value: unknown, path: string) => (value === null ? null : string(value, path)),
          /** What one that was done told, as its command's own answer would have. */
          value: decodeOutcome,
          /** Its rulings and the pictures or recordings it opened. */
          events: list(
            lenient(
              { type: string, eventId: string },
              { payload: lenient({}, { outcome: (value: unknown) => value }) },
            ),
          ),
        },
      ),
    ),
    /**
     * Every sound change the visitor ever heard, oldest first; `sound` is its description and
     * `exit` the exit it was heard through, as `heard` gives them. Only changes the visitor caused
     * include `act` and `cause`.
     */
    soundChanges: list(
      lenient(
        { kind: soundChange, text: string, eventId: string },
        { cause: string, act: string, sound: string, exit: string, distanceM: decodeMixDistance },
      ),
    ),
  },
);
export type WorldLook = ReturnType<typeof look>;

/** `POST /v1/runtime/visitors/look`: what the visitor perceives where they are. */
export function decodeWorldLook(value: unknown): WorldLook {
  if (record(value, "look").ok !== true) throw new ContractDecodeError("look", "expected a look");
  return look(value, "look");
}

// `private` marks what this visitor alone perceived: nobody else there could.
const speech = lenient(
  { speaker: decodePrivateGamePerson, kind: choice("say", "emote", "whisper"), text: string },
  { private: yes },
);
const perception = lenient(
  { category: string },
  { text: string, speech, eventIds: list(string), private: yes, doorSound },
);
/** One thing the visitor perceived: speech with who spoke, or the words that tell it. */
export type WorldPerception = ReturnType<typeof perception>;

/** `POST /v1/runtime/guests/perceptions`: its `items`, oldest first. */
export function decodeWorldPerceptions(value: unknown): readonly WorldPerception[] {
  return list(perception)(record(value, "perceptions").items, "perceptions.items");
}

const HEARING = "hearing";

/**
 * A signed-in visitor's perceptions from their scene feed, oldest first. A sound that stopped or
 * returned keeps its place among them; `worldTurnRecord` finds in their look which sound it is.
 */
export function worldPerceptions(
  frames: readonly ScenePerception[],
  nameOf: (personaId: string) => string,
): readonly WorldPerception[] {
  return frames.map((frame) => {
    if (frame.resolverVersion === "visitor-hearing@1")
      return { category: HEARING, text: frame.description };
    // A piece dealt, shown or passed to this visitor alone.
    if (frame.resolverVersion === "visitor-holding@1")
      return {
        category: "holding",
        ...(frame.reasonCode === "direct-target" && { private: true as const }),
        text: frame.description,
      };
    // A sealed round: that it opened, closed or is due, or what came of this visitor's own orders.
    if (frame.resolverVersion === "visitor-round@1")
      return {
        category: "round",
        ...(frame.reasonCode === "direct-target" && { private: true as const }),
        text: frame.description,
      };
    const said = frame.detailLevel === "full" ? frame.speech : undefined;
    if (said === undefined)
      return { category: frame.modality, text: frame.description, ...heardDoor(frame) };
    const { kind, text, speakerPersonaId: id } = said;
    const mark = kind === "whisper" ? { private: true as const } : {};
    return {
      category: kind,
      ...mark,
      speech: { speaker: { id, name: nameOf(id), kind: "visitor" }, kind, text, ...mark },
    };
  });
}

/**
 * Whether a hearing frame's words tell this change of the look: its text, cut short when long, then
 * why for the actor alone. The frame cites no event.
 */
function tells(
  description: string,
  { text, act, cause }: NonNullable<WorldLook["soundChanges"]>[number],
): boolean {
  const suffixes = act === undefined ? [""] : [` Why? ${act} (${cause}).`, ` Why? ${act}.`];
  return suffixes.some((why) => {
    if (!description.endsWith(why)) return false;
    const told = description.slice(0, description.length - why.length);
    return told === text || (told.endsWith("…") && text.startsWith(told.slice(0, -1)));
  });
}

/** One turn in the shared space: the look after it, and what the visitor was told and perceived. */
export interface WorldTurn {
  readonly look: WorldLook;
  /** Pair the visitor's own command with its result for optional act sounds. */
  readonly command?: { readonly action: VisitorAction; readonly result: VisitorCommandResult };
  /** Why the world refused the visitor's command, or what a ruling on it said. */
  readonly told?: string;
  /** What the visitor perceived since the turn before, oldest first. */
  readonly perceived?: readonly WorldPerception[];
}

/** What the world is sent of a shared world turn, and nothing more of it. */
export const decodeWorldTurnRecord = fields(
  {
    place: fields({ id: string, name: string, description: string }),
    things: list(fields({ id: string, name: string }, { contained: yes, holder: string })),
    /** The handles of what the visitor carries, one for each thing. */
    carried: list(string),
    heard: list(decodeHeardSound),
    /** The turn's own words in order, each with who said it or the sound change it tells. */
    lines: list(
      fields(
        { text: string },
        {
          speaker: fields({ name: string, kind: choice("visitor", "inhabitant") }),
          doorSound,
          change: fields(
            { kind: soundChange },
            { sound: string, exit: string, distanceM: decodeMixDistance },
          ),
        },
      ),
    ),
  },
  {
    people: list(string),
    performed: decodePerformed,
    completed: list(decodePerformed),
    withoutHearing: yes,
  },
);
export type WorldTurnRecord = ReturnType<typeof decodeWorldTurnRecord>;

function performedAct(
  command: WorldTurn["command"],
  spaceId: string,
): WorldTurnRecord["performed"] {
  if (!command) return;
  const { action, result } = command;
  if (result.status !== "committed" || result.visitorSpaceId !== spaceId) return;
  switch (action.kind) {
    case "move":
      return { kind: "move", target: action.exit };
    case "mobility": {
      const act = action.action;
      if (act.kind === "give") return;
      return { kind: act.kind === "placeInContainer" ? "put" : act.kind, target: act.objectId };
    }
    case "sense":
      return "target" in action.action
        ? turnAct(action.action.kind, action.action, result)
        : undefined;
    case "referee":
      return result.chosenEffect;
    case "fasten":
    case "unfasten":
    case "force":
    case "brace":
    case "bar":
      return turnAct(action.kind, action, result);
  }
  return undefined;
}

/**
 * The turn's record. A look lists every change the visitor ever heard, so this turn's are those its
 * perceptions tell, where they tell them, and then those the look before did not have; a first look
 * tells of none by itself.
 */
export function worldTurnRecord(
  { look, told, command, perceived = [] }: WorldTurn,
  before?: WorldTurn,
): WorldTurnRecord {
  type Line = WorldTurnRecord["lines"][number];
  const { spoken, display } = turnNarrator(
    [
      { id: look.spaceId, name: look.name },
      ...look.entities,
      ...look.entities.map(({ container }) => container),
      ...(look.made ?? []),
      ...(look.carried ?? []),
      ...(look.people ?? []),
      ...(look.residents ?? []),
      ...perceived.map(({ speech }) => speech?.speaker),
    ],
    look.inventory,
  );
  const heard = look.withoutHearing ? [] : (look.soundChanges ?? []);
  const changes = new Map(
    heard.map(({ eventId, kind, text, sound, exit, distanceM }): [string, Line] => [
      eventId,
      {
        text: spoken(text) || "The sound changes.",
        change: {
          kind,
          ...(sound === undefined ? {} : { sound }),
          ...(exit === undefined ? {} : { exit }),
          ...(distanceM === undefined ? {} : { distanceM }),
        },
      },
    ]),
  );
  const earlier = new Set(before?.look.soundChanges?.map(({ eventId }) => eventId));
  const cited = new Set<string>();
  const lines: Line[] = [];
  const outcome = told && spoken(told);
  if (outcome) lines.push({ text: outcome });
  for (const { category, text, speech, doorSound, eventIds = [] } of perceived) {
    const id =
      eventIds.find((eventId) => changes.has(eventId)) ??
      (category === HEARING && text !== undefined
        ? heard.find(
            (change) =>
              !earlier.has(change.eventId) && !cited.has(change.eventId) && tells(text, change),
          )?.eventId
        : undefined);
    if (id !== undefined) {
      cited.add(id);
      lines.push(changes.get(id) as Line);
    } else if (speech !== undefined) {
      const name = display(speech.speaker.name, "Someone");
      const words = spoken(speech.text);
      if (words)
        lines.push(
          speech.kind === "emote"
            ? { text: `${name} ${words}` }
            : { text: words, speaker: { name, kind: speech.speaker.kind } },
        );
    } else if (text !== undefined && category !== HEARING) {
      const words = spoken(text);
      if (words)
        lines.push({ text: words, ...(doorSound && !look.withoutHearing && { doorSound }) });
    }
  }
  if (before !== undefined)
    for (const [eventId, line] of changes)
      if (!earlier.has(eventId) && !cited.has(eventId)) lines.push(line);
  const previous = new Set(
    before?.look.acts?.filter((act) => act.status === "committed").map((act) => act.commandId),
  );
  const completed = look.withoutHearing
    ? []
    : (look.acts ?? []).flatMap((act) =>
        act.status === "committed" &&
        act.performed &&
        !previous.has(act.commandId) &&
        !(command?.result.status === "committed" && command.result.commandId === act.commandId)
          ? [act.performed]
          : [],
      );
  const performed = look.withoutHearing ? undefined : performedAct(command, look.spaceId);
  return {
    ...(performed && { performed }),
    ...(completed.length && { completed }),
    place: {
      id: look.spaceId,
      name: display(look.name, "Somewhere"),
      description: spoken(look.description) || "You are here.",
    },
    ...(look.people?.length && {
      people: look.people.map((person) => display(person.name, "Someone")),
    }),
    things: [
      ...look.entities.map(({ id, name, container }) => ({
        id,
        name: display(name, "Something"),
        ...(container && {
          contained: true as const,
          holder: display(container.name, "something"),
        }),
      })),
      ...(look.made ?? []).map(({ id, name }) => ({ id, name: display(name, "Something") })),
    ],
    carried: look.inventory ?? [],
    ...(look.withoutHearing && { withoutHearing: true }),
    heard: look.withoutHearing ? [] : (look.heard ?? []),
    lines,
  };
}
