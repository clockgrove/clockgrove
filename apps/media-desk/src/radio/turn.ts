// One turn as its visitor perceived it, from either of the two records a visitor is given: a private
// game's answer, or the record the client SDK makes of a turn in the world's shared space.
import type { HeardSound, PrivateGameAnswer, WorldTurnRecord } from "@clockgrove/client";
import { decodeWorldTurnRecord } from "@clockgrove/client";
import { buildView, decodeAnswer } from "../picture/view.js";

/** Words the visitor was given: who said them, or the standing sound they tell stopping or starting. */
export interface TurnLine {
  readonly text: string;
  readonly speaker?: { readonly name: string; readonly kind: "visitor" | "inhabitant" };
  readonly change?: { readonly sound?: string; readonly kind: "sound-stopped" | "sound-returned" };
}

export interface HeardTurn {
  /** What makes this turn's moment its own, besides what is said and heard in it. */
  readonly moment: readonly unknown[];
  readonly place: string;
  /** The turn's words in order. */
  readonly lines: readonly TurnLine[];
  readonly heard: readonly HeardSound[];
  /** The standing sounds heard on the turn before. */
  readonly earlier: readonly HeardSound[];
  /** The visitor came here from another place this turn. */
  readonly moved: boolean;
  /** Something that fastens a way or a thing in view opened or shut this turn. */
  readonly door: boolean;
  /** Things carried on the turn before that lie on the floor in view now. */
  readonly dropped: readonly { readonly id: string; readonly name: string }[];
}

/** The body of a radio or ambience request: `answer`, or `world` for the shared space. */
export interface TurnBody {
  readonly answer?: unknown;
  readonly world?: unknown;
  readonly before?: unknown;
}

/** The turn a request holds; `nothing` when it shows no place. */
export function readTurn(body: TurnBody): HeardTurn | "invalid" | "nothing" {
  if ((body.answer === undefined) === (body.world === undefined)) return "invalid";
  try {
    if (body.world !== undefined)
      return worldTurn(
        decodeWorldTurnRecord(body.world),
        body.before === undefined ? undefined : decodeWorldTurnRecord(body.before),
      );
    return gameTurn(
      decodeAnswer(body.answer),
      body.before === undefined ? undefined : decodeAnswer(body.before),
    );
  } catch {
    return "invalid";
  }
}

/** The light of a place too dark to see, where the answer names every place `Darkness`. */
const DARK = "dark";

/**
 * A private game's turn: a refusal's reason alone; else the place's description when the visitor
 * arrives or looks first, the observation, each speech line, each sound change, and the test of
 * skill's words.
 */
function gameTurn(
  answer: PrivateGameAnswer,
  before: PrivateGameAnswer | undefined,
): HeardTurn | "nothing" {
  const view = buildView(answer, before);
  if (view === undefined) return "nothing";
  const { look } = answer;
  const lines: TurnLine[] = [];
  if (answer.refusal !== undefined) lines.push({ text: answer.refusal.reason });
  else {
    const arrived =
      before === undefined || !before.look.ok || !look.ok || before.look.name !== look.name;
    if (look.ok && arrived) lines.push({ text: look.description });
    if (answer.observation !== undefined) lines.push({ text: answer.observation });
    for (const { speaker, text } of answer.speech ?? [])
      lines.push({ text, speaker: { name: speaker.name, kind: speaker.kind } });
    for (const { text, kind, sound } of [...(answer.changes ?? [])].sort(
      (a, b) => a.position - b.position,
    ))
      lines.push({ text, change: { kind, ...(sound === undefined ? {} : { sound }) } });
    if (answer.skill !== undefined) lines.push({ text: answer.skill.words });
  }
  const stayed = view.since?.from === undefined;
  const was = new Map((before?.fastenings ?? []).map((entry) => [entry.target, entry.condition]));
  const carried = new Set((before?.inventory ?? []).map(({ id }) => id));
  return {
    moment: ["game", answer.gameId, answer.guestId, answer.turn],
    place: view.place,
    lines,
    heard: answer.heard ?? [],
    earlier: before?.heard ?? [],
    // A light lit or put out changes the name a dark place is given, not where the visitor is.
    moved: !stayed && answer.light !== DARK && before?.light !== DARK,
    door:
      stayed &&
      (answer.fastenings ?? []).some(
        ({ target, condition }) => was.has(target) && was.get(target) !== condition,
      ),
    // A thing put in or on another did not fall on the floor.
    dropped: stayed
      ? view.things.filter(({ id, holder }) => carried.has(id) && holder === undefined)
      : [],
  };
}

/** A turn in the shared space: the place's description when it is new to them, then its own lines. */
function worldTurn(
  turn: WorldTurnRecord,
  before: WorldTurnRecord | undefined,
): HeardTurn | "nothing" {
  const { place } = turn;
  if (place.name.trim() === "") return "nothing";
  const moved = before !== undefined && before.place.id !== place.id;
  const carried = new Set(before?.carried);
  return {
    moment: ["world", turn, before],
    place: place.name,
    lines: [
      ...(before === undefined || moved || before.place.name !== place.name
        ? [{ text: place.description }]
        : []),
      ...turn.lines,
    ],
    heard: turn.heard,
    earlier: before?.heard ?? [],
    moved,
    door: false,
    dropped: moved ? [] : turn.things.filter(({ id }) => carried.has(id)),
  };
}
