// A turn's script: the turn's own words, in a fixed order, each with who says it. The radio play
// says these lines and nothing else, so it says nothing the words don't.
import type { LookRadio, LookVoice } from "../picture/look.js";
import type { SpeechLine } from "../ports.js";
import type { HeardTurn } from "./turn.js";

export const NARRATOR = "Narrator";

export interface ScriptLine extends SpeechLine {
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
export function scriptOf(turn: HeardTurn, radio: LookRadio): ScriptLine[] {
  return turn.lines.flatMap(({ text, speaker, change }) => {
    const voice =
      speaker === undefined
        ? radio.narrator
        : (radio.voices.get(speaker.name) ??
          (speaker.kind === "visitor" ? radio.visitor : radio.inhabitant));
    const delivery = deliveryOf(voice, turn.dark, change?.kind === "sound-stopped");
    const most = delivery === undefined ? MAX_LINE_CHARS : MAX_DELIVERED_CHARS;
    return piecesOf(text, most).map((words, piece) => ({
      speaker: speaker?.name ?? NARRATOR,
      voice: { model: voice.model, id: voice.id },
      ...(delivery === undefined ? {} : { delivery }),
      words,
      ...(change?.sound === undefined || piece > 0
        ? {}
        : { change: { ...change, sound: change.sound } }),
    }));
  });
}

/**
 * Decision: where a sound through an exit sits, by the exit's compass name: east right, west left,
 * the diagonals half way, anything else in the middle.
 */
export function panOf(exit: string | undefined): number {
  const name = exit?.toLowerCase().trim() ?? "";
  const pans: Record<string, number> = {
    east: 1,
    e: 1,
    west: -1,
    w: -1,
    northeast: 0.5,
    southeast: 0.5,
    ne: 0.5,
    se: 0.5,
    northwest: -0.5,
    southwest: -0.5,
    nw: -0.5,
    sw: -0.5,
  };
  return Object.hasOwn(pans, name) ? (pans[name] ?? 0) : 0;
}
