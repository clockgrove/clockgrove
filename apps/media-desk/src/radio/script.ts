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

/** The lines of a turn, each in its speaker's voice; the narrator says all but speech. */
export function scriptOf(turn: HeardTurn, radio: LookRadio): ScriptLine[] {
  return turn.lines
    .filter(({ text }) => text.trim() !== "")
    .map(({ text, speaker, change }) => ({
      speaker: speaker?.name ?? NARRATOR,
      voice:
        speaker === undefined
          ? radio.narrator
          : (radio.voices.get(speaker.name) ??
            (speaker.kind === "visitor" ? radio.visitor : radio.inhabitant)),
      words: text,
      ...(change?.sound === undefined ? {} : { change: { ...change, sound: change.sound } }),
    }));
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
