import type { PrivateGameAnswer } from "./private-games.js";

/** A picture of what the visitor perceives, drawn by the world's media desk. */
export interface MediaDeskPicture {
  /** `image/svg+xml`. */
  readonly svg: string;
  /** Every fact the picture shows, in words. */
  readonly alt: string;
}

export interface MediaDeskPicturesOptions {
  /** The desk's address. Absent or empty, media is off and no request is ever made. */
  readonly deskUrl?: string | null | undefined;
  readonly fetch?: typeof globalThis.fetch;
  /** How long to wait for a picture before giving up on it; 5 s by default. */
  readonly waitMs?: number;
}

/** Decision: a picture later than this is no longer about the move just made. */
export const MEDIA_DESK_PICTURE_WAIT_MS = 5000;

/**
 * Asks the media desk for a picture of each answer. The answer in words is handed back at once,
 * and the picture comes as its own promise, which resolves `null`, never rejects, when media is
 * off, the desk is down, refuses or is slower than `waitMs`.
 */
export class MediaDeskPictures {
  readonly #url: URL | undefined;
  readonly #fetch: typeof globalThis.fetch;
  readonly #waitMs: number;

  constructor(options: MediaDeskPicturesOptions = {}) {
    this.#url =
      options.deskUrl === undefined || options.deskUrl === null || options.deskUrl.trim() === ""
        ? undefined
        : new URL("/pictures", options.deskUrl);
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#waitMs = options.waitMs ?? MEDIA_DESK_PICTURE_WAIT_MS;
  }

  /** The answer, unchanged and at once, and the picture of it given the visitor's answer before. */
  turn(
    answer: PrivateGameAnswer,
    before?: PrivateGameAnswer,
  ): { readonly answer: PrivateGameAnswer; readonly picture: Promise<MediaDeskPicture | null> } {
    return { answer, picture: this.picture(answer, before) };
  }

  async picture(
    answer: PrivateGameAnswer,
    before?: PrivateGameAnswer,
  ): Promise<MediaDeskPicture | null> {
    const url = this.#url;
    if (url === undefined) return null;
    try {
      const response = await this.#fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(before === undefined ? { answer } : { answer, before }),
        signal: AbortSignal.timeout(this.#waitMs),
      });
      if (!response.ok) return null;
      const body: unknown = await response.json();
      if (typeof body !== "object" || body === null) return null;
      const { svg, alt } = body as Record<string, unknown>;
      return typeof svg === "string" && typeof alt === "string" ? { svg, alt } : null;
    } catch {
      return null;
    }
  }
}
