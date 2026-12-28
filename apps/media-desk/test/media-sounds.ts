import type { PrivateGameAnswer } from "@clockgrove/client";
import { AnswerHistory } from "@clockgrove/client";
import { deskRequest } from "./desk-request.js";
import { mediaDeskRoute } from "./media-desk-url.js";
import type { MediaSettings } from "./media-pictures.js";

/** Ten seconds of the world's sound, mixed by the world's media desk. */
export interface MediaDeskClip {
  /** The clip's media type, such as `audio/mpeg`. */
  readonly type: string;
  /** The clip's bytes, base64. */
  readonly audio: string;
  /** When each sound plays, in seconds, and the fact it stands for. */
  readonly transcript: readonly {
    readonly start: number;
    readonly end: number;
    readonly words: string;
  }[];
}

export interface MediaDeskSoundsOptions {
  /** The desk's address, with its path if it has one. Absent or empty, media is off and no request is ever made. */
  readonly deskUrl?: string | null | undefined;
  readonly fetch?: typeof globalThis.fetch;
  /** How long to wait for a clip before giving up on it; 15 s by default. */
  readonly waitMs?: number;
  /** How long without a message makes the next one a return; 30 minutes by default. */
  readonly returnAfterMs?: number;
  /** The clock, in ms since the epoch. */
  readonly now?: () => number;
}

/** Decision: a clip is about the visit, not the move just made, so it may come later than a picture. */
export const MEDIA_DESK_SOUND_WAIT_MS = 15_000;
/** Decision: a coffee break is not a return; a meal is. */
export const MEDIA_DESK_RETURN_AFTER_MS = 30 * 60_000;

/**
 * Asks the media desk for a ten-second clip of the world on a return and when the player asks,
 * never on any other message. A return is the first message this object sees, or the first after
 * `returnAfterMs` without one. The answer in words is handed back at once; the clip comes as its own
 * promise, which resolves `null`, never rejects, when no clip is due, media is off, ambient sound
 * is not allowed by the latest Settings read (no request is made), the world sends no sound, or the
 * desk is down, refuses or is slower than `waitMs`.
 */
export class MediaDeskSounds {
  readonly #url: URL | undefined;
  readonly #fetch: typeof globalThis.fetch;
  readonly #waitMs: number;
  readonly #returnAfterMs: number;
  readonly #now: () => number;
  #settings: MediaSettings | undefined;
  #last: number | undefined;
  readonly #history = new AnswerHistory();

  constructor(options: MediaDeskSoundsOptions = {}) {
    this.#url =
      options.deskUrl === undefined || options.deskUrl === null || options.deskUrl.trim() === ""
        ? undefined
        : mediaDeskRoute(options.deskUrl, "/sounds");
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#waitMs = options.waitMs ?? MEDIA_DESK_SOUND_WAIT_MS;
    this.#returnAfterMs = options.returnAfterMs ?? MEDIA_DESK_RETURN_AFTER_MS;
    this.#now = options.now ?? Date.now;
  }

  /** Keeps the latest Settings read; until one allows ambient sound, no clip is asked for. */
  useSettings(settings: MediaSettings): void {
    this.#settings = settings;
  }

  /**
   * The answer to one message, unchanged and at once, and the clip when this message is a return
   * or `asked` says the player asked to hear their world. Hand it every answer, from the visitor's
   * first: nothing shown on an earlier turn sounds as new, and when turns are missing, nothing does.
   */
  message(
    answer: PrivateGameAnswer,
    before?: PrivateGameAnswer,
    options: { readonly asked?: boolean } = {},
  ): { readonly answer: PrivateGameAnswer; readonly clip: Promise<MediaDeskClip | null> } {
    const seen = this.#history.add(answer, before);
    const at = this.#now();
    const returning = this.#last === undefined || at - this.#last >= this.#returnAfterMs;
    this.#last = at;
    const due = returning || options.asked === true;
    return { answer, clip: due ? this.clip(answer, before, seen) : Promise.resolve(null) };
  }

  /**
   * The clip of `answer`, given the answer before and `seen`, the ids every earlier answer showed.
   * Without `seen`, nothing sounds as new.
   */
  async clip(
    answer: PrivateGameAnswer,
    before?: PrivateGameAnswer,
    seen?: readonly string[],
  ): Promise<MediaDeskClip | null> {
    const url = this.#url;
    const pass = this.#settings?.media.ambient_sound.allowed ? this.#settings.mediaPass : undefined;
    if (url === undefined || pass === undefined) return null;
    try {
      const response = await this.#fetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${pass}`, "content-type": "application/json" },
        body: JSON.stringify(deskRequest(answer, before, seen)),
        signal: AbortSignal.timeout(this.#waitMs),
      });
      if (!response.ok) return null;
      const body: unknown = await response.json();
      if (typeof body !== "object" || body === null) return null;
      const { type, audio, transcript } = body as Record<string, unknown>;
      if (typeof type !== "string" || typeof audio !== "string" || !Array.isArray(transcript))
        return null;
      const lines = transcript.flatMap((line: unknown) => {
        if (typeof line !== "object" || line === null) return [];
        const { start, end, words } = line as Record<string, unknown>;
        return typeof start === "number" && typeof end === "number" && typeof words === "string"
          ? [{ start, end, words }]
          : [];
      });
      return lines.length === transcript.length ? { type, audio, transcript: lines } : null;
    } catch {
      return null;
    }
  }
}
