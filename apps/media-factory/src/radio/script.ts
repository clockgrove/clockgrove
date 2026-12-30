// A turn's script: the turn's own words, in a fixed order, each with who says it. The radio play
// says these lines and nothing else, so it says nothing the words don't.
import type { LookRadio, LookVoice } from "../picture/look.js";
import type { Maker, MixPart, SpeechLine } from "../ports.js";
import type { HeardTurn, TurnLine } from "./turn.js";

export const NARRATOR = "Narrator";

export interface ScriptLine extends SpeechLine {
  /** The line as the transcript tells it, with the visitors' own names. */
  readonly shown: Pick<SpeechLine, "speaker" | "words">;
  readonly doorSound?: TurnLine["doorSound"];
  /** A standing sound this line tells stopping or starting, as `heard` names and places it. */
  readonly change?: {
    readonly sound: string;
    readonly distanceM?: number;
    readonly exit?: string;
    readonly kind: "sound-stopped" | "sound-returned";
  };
}

/**
 * Decision: the line check takes at most 30 seconds of speech, and the stock voices say some fifteen
 * characters a second, so 300 characters are about 20 seconds, with ten to spare for a slow voice.
 */
export const MAX_LINE_CHARS = 300;
/**
 * Decision: a delivery can ask for slow speech with pauses, so its lines are shorter: 200 characters
 * are 20 seconds at ten a second, with the same ten to spare.
 */
export const MAX_DELIVERED_CHARS = 200;
const sentences = new Intl.Segmenter("en", { granularity: "sentence" });

/** Words in pieces the check can take: whole sentences together, a longer sentence between words. */
function piecesOf(words: string, most: number): string[] {
  const breaks = new RegExp(`[^]{1,${most}}(?=\\s|$)|[^]{1,${most}}`, "gu");
  const pieces: string[] = [];
  let piece = "";
  for (const { segment } of sentences.segment(words)) {
    // A break falls before a space, or inside a word only when the word alone is over a piece.
    const parts = segment.match(breaks) ?? [];
    for (const part of segment.length <= most ? [segment] : parts) {
      if (piece !== "" && (piece + part).trim().length > most) {
        pieces.push(piece.trim());
        piece = "";
      }
      piece += part;
    }
  }
  return [...pieces, piece.trim()].filter((text) => text !== "");
}

/** Split only pieces still too large in UTF-8. encodeInto stops before a partial code point. */
function withinBytes(pieces: string[], bytes: number): string[] | "budget" {
  const encoder = new TextEncoder();
  const buffer = new Uint8Array(bytes);
  const lines: string[] = [];
  for (let rest of pieces) {
    while (rest.length > 0) {
      const { read } = encoder.encodeInto(rest, buffer);
      if (read === 0) return "budget";
      let end = read;
      if (end < rest.length && !/\s/u.test(rest[end]!)) {
        const boundary = rest.slice(0, end).search(/\s\S*$/u);
        if (boundary > 0) end = boundary;
      }
      lines.push(rest.slice(0, end).trimEnd());
      rest = rest.slice(end).trimStart();
    }
  }
  return lines;
}

/** How a voice says a line: its delivery and, in the dark, what the dark adds to it. */
function deliveryOf(voice: LookVoice, dark: boolean, stopped: boolean): string | undefined {
  const said = [
    voice.delivery,
    dark ? voice.dark : undefined,
    stopped ? voice.stopped : undefined,
  ].filter((part) => part !== undefined);
  return said.length === 0 ? undefined : said.join(", ");
}

/**
 * The lines of a turn, each in its speaker's voice and delivery; the narrator says all but speech.
 * Long words are several lines, one after another, and the first of them tells the change.
 */
export function scriptOf(
  turn: HeardTurn,
  radio: LookRadio,
  maxSpeechBytes: Maker["maxSpeechBytes"],
): ScriptLine[] | "budget" {
  const script: ScriptLine[] = [];
  for (const { text, speaker, change, doorSound } of turn.lines) {
    const name = speaker?.name ?? NARRATOR;
    const voice =
      speaker === undefined
        ? radio.narrator
        : (radio.voices.get(speaker.name) ??
          (speaker.kind === "visitor" ? radio.visitor : radio.inhabitant));
    const delivery = deliveryOf(voice, turn.dark, change?.kind === "sound-stopped");
    const most = delivery === undefined ? MAX_LINE_CHARS : MAX_DELIVERED_CHARS;
    const bytes = maxSpeechBytes?.(voice.model);
    const pieces = piecesOf(turn.cast.marked(text), Math.min(most, Math.max(1, bytes ?? most)));
    const lines = bytes !== undefined && bytes < most * 4 ? withinBytes(pieces, bytes) : pieces;
    if (lines === "budget") return "budget";
    for (const [piece, words] of lines.entries())
      script.push({
        speaker: speaker?.kind === "visitor" ? turn.cast.label(speaker.name) : name,
        voice: { model: voice.model, id: voice.id },
        ...(delivery === undefined ? {} : { delivery }),
        words: turn.cast.sent(words),
        shown: { speaker: name, words: turn.cast.shown(words) },
        ...(piece === 0 && doorSound && { doorSound }),
        ...(change?.sound === undefined || piece > 0
          ? {}
          : { change: { ...change, sound: change.sound } }),
      });
  }
  return script;
}

type Bearing = Pick<MixPart, "direction" | "pan">;

// The listener faces north. Diagonals keep half of the side pan.
const bearings = new Map<string, Bearing>([
  ["north", { direction: "front", pan: 0 }],
  ["south", { direction: "back", pan: 0 }],
  ["east", { pan: 1 }],
  ["west", { pan: -1 }],
  ["northeast", { direction: "front", pan: 0.5 }],
  ["northwest", { direction: "front", pan: -0.5 }],
  ["southeast", { direction: "back", pan: 0.5 }],
  ["southwest", { direction: "back", pan: -0.5 }],
  ["up", { direction: "above", pan: 0 }],
  ["down", { direction: "below", pan: 0 }],
]);
const aliases = new Map([
  ["n", "north"],
  ["s", "south"],
  ["w", "west"],
  ["e", "east"],
  ["ne", "northeast"],
  ["nw", "northwest"],
  ["se", "southeast"],
  ["sw", "southwest"],
  ["above", "up"],
  ["below", "down"],
]);

/** Only the listener's added phrase can describe an opaque exit. The sound itself is a label. */
export function placedSound(sound: string, words: string, exit?: string) {
  if (!exit) return { name: words };
  const phrase = words.startsWith(`${sound} `)
    ? words.slice(sound.length).trim().toLowerCase()
    : "";
  const label = phrase.replace(/^(?:comes? )?from (?:the )?/, "").replace(/[.!?]$/, "");
  const named = aliases.get(label) ?? label;
  const stated = bearings.get(named);
  if (stated) {
    const name = label.length <= 2 && named !== label ? `${words} (${named})` : words;
    return { name, ...stated };
  }

  const key = exit.trim().toLowerCase();
  const compass = aliases.get(key) ?? key;
  const bearing = bearings.get(compass);
  const name = bearing ? `${words} (${compass})` : words === sound ? `${words} (${exit})` : words;
  return { name, ...(bearing ?? { pan: 0 }) };
}
