import type { PrivateGameAnswer } from "@clockgrove/client";
import { type WorldTurn, worldTurnRecord } from "@clockgrove/client";
import {
  MEDIA_REFUSAL_SENTENCES,
  type SoundCue,
  type SoundMemory,
} from "@clockgrove/contracts/client";
import { mediaDeskRoute } from "./media-desk-url.js";
import type { MediaSettings } from "./media-pictures.js";

/** One entry of a clip's transcript: a sound by its name, or a line by its speaker and words. */
export type MediaDeskRadioLine = { readonly start: number; readonly end: number } & (
  | { readonly name: string }
  | { readonly speaker: string; readonly words: string }
);

/** A turn as a radio play, made by AI: its audio, and when each line and sound plays. */
export interface MediaDeskRadioPlay {
  readonly madeBy: "ai";
  /** `Made by AI.`, for the player to see with the clip. */
  readonly label: string;
  readonly type: string;
  /** The clip's bytes, base64. */
  readonly audio: string;
  readonly transcript: readonly MediaDeskRadioLine[];
}

/** What the player is told instead of a clip: the owner's media budget is spent. */
export interface MediaDeskRadioTold {
  readonly told: string;
}

const BUDGET_SPENT: MediaDeskRadioTold = { told: MEDIA_REFUSAL_SENTENCES.budget_spent };

/** The place's sound alone, mixed by the world's media desk. */
export interface MediaDeskAmbience {
  readonly madeBy?: "ai";
  readonly type: string;
  readonly audio: string;
  readonly transcript: readonly MediaDeskRadioLine[];
}

/** A single character in the released game knowledge. Times are simulation milliseconds. */
export interface HearingReview {
  readonly actor: string;
  readonly sounds?: readonly (SoundCue & { readonly at: number })[];
}

export function memoryWords(witness: string, cue: SoundCue) {
  return `${witness}’s memory of ${cue.effect}${cue.distance > 0 ? ", faintly" : ""}${cue.bearing ? `, from ${cue.bearing}` : ""}.`;
}

export interface MediaDeskRadioOptions {
  /** The desk's address, with its path if it has one. Absent or empty, media is off and no request is ever made. */
  readonly deskUrl?: string | null | undefined;
  readonly fetch?: typeof globalThis.fetch;
  /** How long to wait for a play before giving up on it; 190 s by default. */
  readonly waitMs?: number;
}

/** Decision: the desk gives a play 180 s (`RADIO_DEADLINE_MS`), and its answer ten more to arrive. */
export const MEDIA_DESK_RADIO_WAIT_MS = 190_000;

function lines(value: unknown): MediaDeskRadioLine[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const read = value.flatMap((line: unknown): MediaDeskRadioLine[] => {
    if (typeof line !== "object" || line === null) return [];
    const { start, end, name, speaker, words } = line as Record<string, unknown>;
    if (typeof start !== "number" || typeof end !== "number") return [];
    if (typeof speaker === "string" && typeof words === "string")
      return [{ start, end, speaker, words }];
    return typeof name === "string" ? [{ start, end, name }] : [];
  });
  return read.length === value.length ? read : undefined;
}

/** What the desk is sent of a shared world turn: the record of it, and of the turn before. */
function worldBody(turn: WorldTurn, before?: WorldTurn) {
  return {
    world: worldTurnRecord(turn, before),
    ...(before === undefined ? {} : { before: worldTurnRecord({ look: before.look }) }),
  };
}

/**
 * Hears each turn as a radio play from the world's media desk, once the player turns sound on. The
 * answer in words is handed back at once and stands alone; the play comes as its own promise. It
 * resolves `null`, never rejects, when sound is off, media is off or the latest Settings read does
 * not allow `voice` (no request is made), when a line failed its check, or when the desk is down,
 * refuses or is slower than `waitMs`. When the owner's media budget is spent it resolves with what
 * the player is told, and play goes on in words.
 */
export class MediaDeskRadio {
  readonly #desk: string | undefined;
  readonly #fetch: typeof globalThis.fetch;
  readonly #waitMs: number;
  #settings: MediaSettings | undefined;
  #on = false;

  constructor(options: MediaDeskRadioOptions = {}) {
    this.#desk =
      options.deskUrl === undefined || options.deskUrl === null || options.deskUrl.trim() === ""
        ? undefined
        : options.deskUrl;
    // An address that is no URL is refused here, not at the first play.
    if (this.#desk !== undefined) mediaDeskRoute(this.#desk, "/radio");
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#waitMs = options.waitMs ?? MEDIA_DESK_RADIO_WAIT_MS;
  }

  /** Whether the player has turned sound on. It is off until they do. */
  get soundOn(): boolean {
    return this.#on;
  }

  /** The player turns sound on or off. */
  sound(on: boolean): void {
    this.#on = on;
  }

  /** Keeps the latest Settings read; until one allows `voice`, no play is asked for. */
  useSettings(settings: MediaSettings): void {
    this.#settings = settings;
  }

  /** The answer to one turn, unchanged and at once, and its radio play while sound is on. */
  turn(
    answer: PrivateGameAnswer,
    before?: PrivateGameAnswer,
  ): {
    readonly answer: PrivateGameAnswer;
    readonly play: Promise<MediaDeskRadioPlay | MediaDeskRadioTold | null>;
  } {
    return { answer, play: this.#on ? this.play(answer, before) : Promise.resolve(null) };
  }

  /**
   * One turn in the world's shared space, unchanged and at once, and its radio play while sound is
   * on: the visitor's look after it and what they perceived, with `before`, their turn before.
   */
  worldTurn(
    turn: WorldTurn,
    before?: WorldTurn,
  ): {
    readonly turn: WorldTurn;
    readonly play: Promise<MediaDeskRadioPlay | MediaDeskRadioTold | null>;
  } {
    return {
      turn,
      play: this.#on ? this.#play(worldBody(turn, before)) : Promise.resolve(null),
    };
  }

  async play(
    answer: PrivateGameAnswer,
    before?: PrivateGameAnswer,
  ): Promise<MediaDeskRadioPlay | MediaDeskRadioTold | null> {
    return this.#play({ answer, before });
  }

  async #play(asked: object): Promise<MediaDeskRadioPlay | MediaDeskRadioTold | null> {
    const body = await this.#ask("/radio", "voice", asked);
    if (body === "budget") return BUDGET_SPENT;
    if (body === undefined || body.sent === false) return null;
    const transcript = lines(body.transcript);
    const { madeBy, label, type, audio } = body;
    if (
      madeBy !== "ai" ||
      typeof label !== "string" ||
      typeof type !== "string" ||
      typeof audio !== "string" ||
      transcript === undefined
    )
      return null;
    return { madeBy, label, type, audio, transcript };
  }

  /**
   * The sound of the visitor's place alone; `null` where they hear nothing or it can't come; or,
   * when the owner's media budget is spent, what the player is told.
   */
  async place(
    answer: PrivateGameAnswer,
    before?: PrivateGameAnswer,
  ): Promise<MediaDeskAmbience | MediaDeskRadioTold | null> {
    return this.#place({ answer, before });
  }

  /** Ask for a reply source's own account. Only its nonverbal cue travels to the desk. */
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
      ? await this.#place({ memory: { witness, lengthMs: until - from, sounds } })
      : null;
    return clip && "audio" in clip ? clip : { ...clip, transcript: words };
  }

  /** As `place`, for a visitor of the world's shared space. */
  async worldPlace(turn: WorldTurn): Promise<MediaDeskAmbience | MediaDeskRadioTold | null> {
    return this.#place(worldBody(turn));
  }

  async #place(asked: object): Promise<MediaDeskAmbience | MediaDeskRadioTold | null> {
    if (!this.#on) return null;
    const body = await this.#ask("/ambience", "ambient_sound", asked);
    if (body === "budget") return BUDGET_SPENT;
    if (body === undefined || body.silent !== false) return null;
    const transcript = lines(body.transcript);
    const { madeBy, type, audio } = body;
    if (typeof type !== "string" || typeof audio !== "string" || transcript === undefined)
      return null;
    return { ...(madeBy === "ai" ? { madeBy } : {}), type, audio, transcript };
  }

  /** The desk's answer; `budget` when the Settings read or the desk says the budget is spent. */
  async #ask(
    path: `/${string}`,
    kind: "voice" | "ambient_sound",
    asked: object,
  ): Promise<Record<string, unknown> | "budget" | undefined> {
    const allowed = this.#settings?.media[kind];
    if (this.#desk === undefined || allowed === undefined) return undefined;
    if (!allowed.allowed) return allowed.reason === "budget_spent" ? "budget" : undefined;
    const pass = this.#settings?.mediaPass;
    if (pass === undefined) return undefined;
    try {
      const response = await this.#fetch(mediaDeskRoute(this.#desk, path), {
        method: "POST",
        headers: { authorization: `Bearer ${pass}`, "content-type": "application/json" },
        body: JSON.stringify(asked),
        signal: AbortSignal.timeout(this.#waitMs),
      });
      if (response.status === 402) return "budget";
      if (!response.ok) return undefined;
      const body: unknown = await response.json();
      if (typeof body !== "object" || body === null) return undefined;
      const answer = body as Record<string, unknown>;
      return answer.why === "budget" ? "budget" : answer;
    } catch {
      return undefined;
    }
  }
}
