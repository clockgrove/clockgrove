import {
  type PrivateGameAnswer as Answer,
  MEDIA_REFUSAL_SENTENCES,
  memoryWords,
  type SoundCue,
  type SoundMemory,
  type WorldTurn,
  worldTurnRecord,
} from "@clockgrove/client";
import { DeskFixture } from "./desk-request.js";

type HearingReview = { actor: string; sounds?: readonly (SoundCue & { at: number })[] };
type AudioReply = {
  audio: string;
  type: string;
  transcript: { id: string; start: number; end: number }[];
  madeBy?: string;
  label?: string;
  why?: string;
  silent?: boolean;
  sent?: boolean;
};
function worldBody(turn: WorldTurn, before?: WorldTurn) {
  return {
    world: worldTurnRecord(turn, before),
    ...(before === undefined ? {} : { before: worldTurnRecord({ look: before.look }) }),
  };
}
export class MediaDeskRadio extends DeskFixture {
  on = false;
  sound(on: boolean) {
    this.on = on;
  }
  turn(
    answer: Answer,
    before?: Answer,
  ): { answer: Answer; play: ReturnType<MediaDeskRadio["read"]> } {
    return { answer, play: this.read({ answer, before }, true) };
  }
  worldTurn(turn: WorldTurn, before?: WorldTurn) {
    return { turn, play: this.read(worldBody(turn, before), true) };
  }
  worldPlace(turn: WorldTurn) {
    return this.read(worldBody(turn));
  }
  place(answer: Answer, before?: Answer) {
    return this.read({ answer, before });
  }
  async read(body: object, play = false) {
    if (!this.on) return null;
    const result = await this.post<AudioReply>(
      play ? "radio" : "ambience",
      play ? "voice" : "ambient_sound",
      body,
    );
    if (result?.why === "budget") return { told: MEDIA_REFUSAL_SENTENCES.budget_spent };
    if (!result?.audio || result.sent === false || result.silent) return null;
    const { type, audio, madeBy, label } = result;
    const transcript = result.transcript.map(({ id: _id, ...line }) => line);
    return { type, audio, transcript, ...(madeBy && { madeBy }), ...(play && { label }) };
  }
  async memory(source: { readonly memory?: SoundMemory }) {
    if (!source.memory) return null;
    const { witness, ...cue } = source.memory;
    return this.review({ actor: witness, sounds: [{ ...cue, at: 0 }] }, 0, cue.lengthMs);
  }

  /** Hear one character over [from, until), retaining the transcript even when sound is off. */
  async review(character: HearingReview, from: number, until: number) {
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(until) || from < 0 || until <= from)
      return null;
    const witness = character.actor;
    const sounds = (character.sounds ?? []).flatMap(
      ({ at, lengthMs, effect, distance, bearing }) => {
        const start = Math.max(at, from);
        const end = Math.min(at + lengthMs, until);
        return end <= start
          ? []
          : [
              {
                at: start - from,
                lengthMs: end - start,
                effect,
                distance,
                ...(bearing && { bearing }),
              },
            ];
      },
    );
    const words = sounds.map((sound) => ({
      start: sound.at / 1000,
      end: (sound.at + sound.lengthMs) / 1000,
      name: memoryWords(witness, sound),
    }));
    const clip = sounds.length
      ? await this.read({ memory: { witness, lengthMs: until - from, sounds } })
      : null;
    return clip && "audio" in clip ? clip : { ...clip, transcript: words };
  }

  /** As `place`, for a visitor of the world's shared space. */
}
