// One turn as its visitor perceived it, from either of the two records a visitor is given: a private
// game's answer, or the record the client SDK makes of a turn in the world's shared space.
import type { HeardSound, PrivateGameAnswer, WorldTurnRecord } from "@clockgrove/client";
import { decodeWorldTurnRecord } from "@clockgrove/client";
import { buildView, decodeAnswer } from "../picture/view.js";
import { type Cast, castOf } from "../visitors.js";

/** Words the visitor was given: who said them, or the standing sound they tell stopping or starting. */
export interface TurnLine {
  readonly doorSound?: WorldTurnRecord["lines"][number]["doorSound"];
  readonly text: string;
  readonly speaker?: { readonly name: string; readonly kind: "visitor" | "inhabitant" };
  readonly change?: {
    readonly sound?: string;
    readonly distanceM?: number;
    /** The exit it was heard through; absent when it is where the visitor is. */
    readonly exit?: string;
    readonly kind: "sound-stopped" | "sound-returned";
  };
}

export interface HeardTurn {
  readonly placeId?: string;
  readonly completed?: readonly Pick<HeardTurn, "performed" | "door" | "moved" | "dropped">[];
  /** What makes this turn's moment its own, besides what is said and heard in it. */
  readonly moment: readonly unknown[];
  readonly place: string;
  /** The visitor is where it is too dark to see. */
  readonly dark: boolean;
  /** The turn's words in order. */
  readonly lines: readonly TurnLine[];
  /** What the voices call the visitors in those lines. */
  readonly cast: Cast;
  readonly heard: readonly HeardSound[];
  /** The standing sounds heard on the turn before. */
  readonly earlier: readonly HeardSound[];
  /** The visitor came here from another place this turn. */
  readonly moved: boolean;
  readonly fromDark: boolean;
  readonly performed: WorldTurnRecord["performed"];
  readonly withoutHearing?: true;
  /** Something that fastens a way or a thing in view opened or shut this turn. */
  readonly door: boolean;
  /** A hidden impact carries only its material lookup key and a generic noun. */
  readonly dropped: readonly { readonly id: string; readonly name: string }[];
}

/** The body of a radio or ambience request: `answer`, or `world` for the shared space. */
export interface TurnBody {
  readonly answer?: unknown;
  readonly world?: unknown;
  readonly door?: unknown;
  readonly before?: unknown;
  /** Players the turn's words may name, there or not. */
  readonly visitors?: unknown;
}

/** The turn a request holds; `nothing` when it shows no place. */
export function readTurn(body: TurnBody): HeardTurn | "invalid" | "nothing" {
  if ((body.answer === undefined) === (body.world === undefined)) return "invalid";
  const { visitors = [] } = body;
  if (!Array.isArray(visitors) || !visitors.every((name) => typeof name === "string"))
    return "invalid";
  try {
    if (body.world !== undefined)
      return worldTurn(
        decodeWorldTurnRecord(body.world),
        body.before === undefined ? undefined : decodeWorldTurnRecord(body.before),
        body.door === true,
        visitors,
      );
    return gameTurn(
      decodeAnswer(body.answer),
      body.before === undefined ? undefined : decodeAnswer(body.before),
      visitors,
    );
  } catch {
    return "invalid";
  }
}

/**
 * The things put down: carried before, fewer carried now, and on the floor only now. A group's
 * things share one handle, so carrying one and seeing another is no drop; nor can one put down
 * beside another of its group be told from the one already lying there, so it makes no sound.
 */
function putDown(
  floor: readonly { readonly id: string; readonly name: string }[],
  floorBefore: readonly { readonly id: string }[],
  carried: readonly string[],
  carriedBefore: readonly string[],
) {
  const count = (ids: readonly string[], id: string) => ids.filter((held) => held === id).length;
  return floor.filter(
    ({ id }) =>
      count(carriedBefore, id) > count(carried, id) &&
      !floorBefore.some((thing) => thing.id === id),
  );
}

/** The light of a place too dark to see, where the answer names every place `Darkness`. */
const DARK = "dark";
/** The place's words in a look at the dark of the shared space, which gives no light. */
const DARK_PLACE = { name: "Darkness", description: "It is too dark to see." };

type Heard = Pick<
  NonNullable<PrivateGameAnswer["heardSince"]>[number],
  "text" | "kind" | "sound" | "exit" | "distanceM" | "position"
>;

/** Sound changes as lines, in the order they were heard. */
const changeLines = (changes: readonly Heard[]): TurnLine[] =>
  [...changes]
    .sort((a, b) => a.position - b.position)
    .map(({ text, kind, sound, exit, distanceM }) => ({
      text,
      change: {
        kind,
        ...(sound === undefined ? {} : { sound }),
        ...(exit === undefined ? {} : { exit }),
        ...(distanceM === undefined ? {} : { distanceM }),
      },
    }));

/** What others' actions made the visitor hear that neither the answer before nor `changes` told. */
function heardSince(answer: PrivateGameAnswer, before: PrivateGameAnswer | undefined) {
  const told = [...(before?.changes ?? []), ...(before?.heardSince ?? [])];
  const last = Math.max(-1, ...told.map(({ position }) => position));
  const own = new Set((answer.changes ?? []).map(({ position }) => position));
  return (answer.heardSince ?? []).filter(({ position }) => position > last && !own.has(position));
}

function gameCast(answers: readonly PrivateGameAnswer[], visitors: readonly string[]) {
  const people = answers.flatMap((answer) => [
    ...answer.people,
    ...(answer.speech ?? []).map(({ speaker }) => speaker),
  ]);
  const named = (kind: "visitor" | "inhabitant") =>
    people.filter((person) => person.kind === kind).map(({ name }) => name);
  const authored = answers.flatMap(({ look, inventory }) => [
    ...inventory.map(({ name }) => name),
    ...(look.ok ? [look.name, ...look.entities.map(({ name }) => name)] : []),
  ]);
  return castOf([...visitors, ...named("visitor")], [...named("inhabitant"), ...authored]);
}

function worldCast(turns: readonly WorldTurnRecord[], visitors: readonly string[]) {
  const speakers = turns.flatMap(({ lines }) => lines.flatMap(({ speaker }) => speaker ?? []));
  const named = (kind: "visitor" | "inhabitant") =>
    speakers.filter((speaker) => speaker.kind === kind).map(({ name }) => name);
  return castOf(
    [...visitors, ...turns.flatMap(({ people }) => people ?? []), ...named("visitor")],
    [
      ...named("inhabitant"),
      ...turns.flatMap(({ place, things }) => [place.name, ...things.map(({ name }) => name)]),
    ],
  );
}

/**
 * A private game's turn: first what others' actions made the visitor hear since the answer before;
 * then a refusal's reason alone; else the place's description when the visitor
 * arrives or looks first, the observation, each speech line, each sound change, and the test of
 * skill's words.
 */
function gameTurn(
  answer: PrivateGameAnswer,
  before: PrivateGameAnswer | undefined,
  visitors: readonly string[],
): HeardTurn | "nothing" {
  const view = buildView(answer, before);
  if (view === undefined) return "nothing";
  const { look } = answer;
  const lines: TurnLine[] = changeLines(heardSince(answer, before));
  if (answer.refusal !== undefined) lines.push({ text: answer.refusal.reason });
  else {
    const arrived =
      before === undefined || !before.look.ok || !look.ok || before.look.name !== look.name;
    if (look.ok && arrived) lines.push({ text: look.description });
    if (answer.observation !== undefined) lines.push({ text: answer.observation });
    for (const { speaker, text } of answer.speech ?? [])
      lines.push({ text, speaker: { name: speaker.name, kind: speaker.kind } });
    lines.push(...changeLines(answer.changes ?? []));
    if (answer.skill !== undefined) lines.push({ text: answer.skill.words });
  }
  const performed =
    answer.refusal || answer.skill?.happens === false ? undefined : answer.performed;
  const fromDark = before?.light === DARK;
  const stayed = view.since?.from === undefined;
  const was = new Map((before?.fastenings ?? []).map((entry) => [entry.target, entry.condition]));
  // A thing put in or on another did not fall on the floor.
  const loose = view.things.filter(({ holder }) => holder === undefined);
  const looseBefore = before?.look.ok
    ? before.look.entities.filter(({ container }) => container === undefined)
    : [];
  return {
    moment: ["game", answer.gameId, answer.guestId, answer.turn],
    place: view.place,
    dark: answer.light === DARK,
    lines,
    cast: gameCast(before ? [answer, before] : [answer], visitors),
    heard: answer.heard ?? [],
    earlier: before?.heard ?? [],
    // A light lit or put out changes the name a dark place is given, not where the visitor is.
    performed,
    fromDark,
    moved:
      !answer.refusal &&
      (performed?.kind === "move" ||
        (!stayed &&
          ((answer.moves !== undefined && before?.moves !== undefined) ||
            (answer.light !== DARK && !fromDark)))),
    door:
      stayed &&
      (answer.fastenings ?? []).some(
        ({ target, condition }) => was.has(target) && was.get(target) !== condition,
      ),
    dropped: stayed
      ? putDown(
          loose,
          looseBefore,
          answer.inventory.map(({ id }) => id),
          (before?.inventory ?? []).map(({ id }) => id),
        )
      : [],
  };
}

function arrival({ place, things, people }: WorldTurnRecord) {
  const here = [
    ...(people ?? []),
    ...things.map(({ name, holder }) => (holder ? `${name} in or on ${holder}` : name)),
  ];
  return [
    { text: place.description },
    ...(here.length ? [{ text: `Here: ${here.join(", ")}.` }] : []),
  ];
}

function darkPlace(place: WorldTurnRecord["place"]) {
  return (
    (place.name === DARK_PLACE.name && place.description === DARK_PLACE.description) ||
    (place.name === "Somewhere" && place.description === "You cannot see.")
  );
}

/** A turn in the shared space: the place's description when it is new to them, then its own lines. */
function worldTurn(
  turn: WorldTurnRecord,
  before: WorldTurnRecord | undefined,
  witnessedDoor: boolean,
  visitors: readonly string[],
): HeardTurn | "nothing" {
  const { place } = turn;
  const loose = turn.things.filter(({ contained }) => !contained);
  if (place.name.trim() === "") return "nothing";
  const dark = darkPlace(place);
  function impact(id: string) {
    return dark ? [{ id, name: "Something" }] : loose.filter((thing) => thing.id === id);
  }
  const door = (act: WorldTurnRecord["performed"]) =>
    act?.kind === "fasten" ||
    act?.kind === "unfasten" ||
    act?.kind === "force" ||
    act?.kind === "bar";
  const completed = (turn.completed ?? []).map((performed) => ({
    performed,
    moved: performed.kind === "move",
    door: door(performed),
    dropped: performed.kind === "drop" ? impact(performed.target) : [],
  }));
  const walked = completed.some((act) => act.moved);
  const moved =
    walked ||
    turn.performed?.kind === "move" ||
    (before !== undefined && before.place.id !== place.id);
  return {
    moment: ["world", turn, before, ...(witnessedDoor ? ["door"] : [])],
    place: place.name,
    dark,
    placeId: place.id,
    completed,
    lines: [
      ...(before === undefined || moved || before.place.name !== place.name ? arrival(turn) : []),
      ...turn.lines,
    ],
    cast: worldCast(before ? [turn, before] : [turn], visitors),
    heard: turn.heard,
    earlier: before?.heard ?? [],
    moved: walked ? turn.performed?.kind === "move" : moved,
    performed: turn.performed,
    fromDark: before !== undefined && darkPlace(before.place),
    ...(turn.withoutHearing && { withoutHearing: true }),
    // Listener captions already supply the authored effect, including deliberate silence.
    door:
      door(turn.performed) ||
      (witnessedDoor && !turn.withoutHearing && !turn.lines.some((line) => line.doorSound)),
    dropped:
      turn.performed?.kind === "drop"
        ? impact(turn.performed.target)
        : before === undefined || moved || completed.length > 0 || turn.performed?.kind === "bar"
          ? []
          : putDown(
              loose,
              before.things.filter(({ contained }) => !contained),
              turn.carried,
              before.carried,
            ),
  };
}
