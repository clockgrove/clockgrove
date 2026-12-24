// A turn's script: the turn's own words, in a fixed order, each with who says it. The radio play
// says these lines and nothing else, so it says nothing the words don't.
import type { LookRadio } from "../picture/look.js";
import type { HeardTurn } from "./turn.js";

export const NARRATOR = "Narrator";

export interface ScriptLine {
  readonly speaker: string;
  readonly voice: string;
  readonly words: string;
  /** A standing sound this line tells stopping or starting, as `heard` names and places it. */
  readonly change?: {
    readonly sound: string;
    readonly exit?: string;
    readonly kind: "sound-stopped" | "sound-returned";
  };
}

/**
 * Decision: the line check takes at most 30 seconds of speech, and the stock voices say some fifteen
 * characters a second, so 300 characters are about 20 seconds, with ten to spare for a slow voice.
 */
export const MAX_LINE_CHARS = 300;
const PIECE = new RegExp(`[^]{1,${MAX_LINE_CHARS}}(?=\\s|$)|[^]{1,${MAX_LINE_CHARS}}`, "gu");
const sentences = new Intl.Segmenter("en", { granularity: "sentence" });

/** Words in pieces the check can take: whole sentences together, a longer sentence between words. */
function piecesOf(words: string): string[] {
  const pieces: string[] = [];
  let piece = "";
  for (const { segment } of sentences.segment(words)) {
    // A break falls before a space, or inside a word only when the word alone is over a piece.
    const parts = segment.match(PIECE) ?? [];
    for (const part of segment.length <= MAX_LINE_CHARS ? [segment] : parts) {
      if (piece !== "" && (piece + part).trim().length > MAX_LINE_CHARS) {
        pieces.push(piece.trim());
        piece = "";
      }
      piece += part;
    }
  }
  return [...pieces, piece.trim()].filter((text) => text !== "");
}

/**
 * The lines of a turn, each in its speaker's voice; the narrator says all but speech. Long words are
 * several lines, one after another, and the first of them tells the change.
 */
export function scriptOf(turn: HeardTurn, radio: LookRadio): ScriptLine[] {
  return turn.lines.flatMap(({ text, speaker, change }) =>
    piecesOf(text).map((words, piece) => ({
      speaker: speaker?.name ?? NARRATOR,
      voice:
        speaker === undefined
          ? radio.narrator
          : (radio.voices.get(speaker.name) ??
            (speaker.kind === "visitor" ? radio.visitor : radio.inhabitant)),
      words,
      ...(change?.sound === undefined || piece > 0
        ? {}
        : { change: { ...change, sound: change.sound } }),
    })),
  );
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
  return pans[name] ?? 0;
}
