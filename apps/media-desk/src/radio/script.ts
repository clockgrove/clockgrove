// A turn's script: the answer's own words, in a fixed order, each with who says it. The radio play
// says these lines and nothing else, so it says nothing the words don't.
import type { PrivateGameAnswer } from "@clockgrove/client";
import type { LookRadio } from "../picture/look.js";

export const NARRATOR = "Narrator";
/** From Assetgrove's `speakConversation`: at most 32 lines in one call. */
export const MAX_LINES = 32;

export interface ScriptLine {
  readonly speaker: string;
  readonly voice: string;
  readonly words: string;
  /** A standing sound this line tells stopping or starting, by its id. */
  readonly change?: { readonly sound: string; readonly kind: "sound-stopped" | "sound-returned" };
}

/**
 * The lines of a turn, from this visitor's answer and their answer before: a refusal's reason
 * alone; else the place's description when they arrive or look first, the observation, each speech
 * line in its speaker's voice, each sound change, and the test of skill's words.
 */
export function scriptOf(
  answer: PrivateGameAnswer,
  before: PrivateGameAnswer | undefined,
  radio: LookRadio,
): ScriptLine[] {
  const narrator = (words: string): ScriptLine => ({
    speaker: NARRATOR,
    voice: radio.narrator,
    words,
  });
  const lines: ScriptLine[] = [];
  if (answer.refusal !== undefined) lines.push(narrator(answer.refusal.reason));
  else {
    const look = answer.look;
    const arrived =
      before === undefined || !before.look.ok || !look.ok || before.look.name !== look.name;
    if (look.ok && arrived) lines.push(narrator(look.description));
    if (answer.observation !== undefined) lines.push(narrator(answer.observation));
    for (const { speaker, text } of answer.speech ?? [])
      lines.push({
        speaker: speaker.name,
        voice:
          radio.voices.get(speaker.name) ??
          (speaker.kind === "visitor" ? radio.visitor : radio.inhabitant),
        words: text,
      });
    for (const change of [...(answer.changes ?? [])].sort((a, b) => a.position - b.position))
      lines.push({
        ...narrator(change.text),
        ...(change.sound === undefined
          ? {}
          : { change: { sound: change.sound, kind: change.kind } }),
      });
    if (answer.skill !== undefined) lines.push(narrator(answer.skill.words));
  }
  return lines.filter(({ words }) => words.trim() !== "").slice(0, MAX_LINES);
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
