import type { PrivateGameAnswer, PrivateGameWhyChain } from "@clockgrove/client";
import { AnswerHistory, WHY_PANELS, whyPanels } from "@clockgrove/client";
import type { NotebookPage, SettingsView } from "@clockgrove/contracts/client";
import { deskRequest } from "./desk-request.js";
import { mediaDeskRoute } from "./media-desk-url.js";

/** A picture of what the visitor perceives, drawn by the world's media desk. */
export interface MediaDeskPicture {
  /** `image/svg+xml`. */
  readonly svg: string;
  /** Every fact the picture shows, in words. */
  readonly alt: string;
}

/** A painting the desk checked against the record: AI-made, and labelled so in its file and here. */
export interface MediaDeskPainting {
  /** The painting's media type, such as `image/png`. */
  readonly type: string;
  /** The painting's bytes in base64; the file carries the AI mark. */
  readonly image: string;
  /** Starts "Made by AI." and names every fact the painting shows. */
  readonly alt: string;
  readonly madeBy: "ai";
}

/** A Why strip the desk checked against its chain: one AI-made picture, labelled so. */
export interface MediaDeskWhyStrip {
  readonly type: string;
  /** The strip's bytes in base64; the file carries the AI mark. */
  readonly image: string;
  /** Starts "Made by AI." and lists the captions in order. */
  readonly alt: string;
  readonly madeBy: "ai";
}

/** Why a turn's picture is asked for: a look around, or a return. A move asks for neither. */
export type MediaDeskAsked = "look" | "return";

export interface MediaDeskPicturesOptions {
  /** The desk's address, with its path if it has one. Absent or empty, media is off and no request is ever made. */
  readonly deskUrl?: string | null | undefined;
  readonly fetch?: typeof globalThis.fetch;
  /** How long to wait for a picture before giving up on it; 5 s by default. */
  readonly waitMs?: number;
  /** How long to wait for a painting before the drawn picture is asked for; 100 s by default. */
  readonly paintWaitMs?: number;
}

/** Decision: a picture later than this is no longer about the move just made. */
export const MEDIA_DESK_PICTURE_WAIT_MS = 5000;
/** Decision: the desk gives a painting up after 90 s; this leaves its answer time to arrive. */
export const MEDIA_DESK_PAINTING_WAIT_MS = 100_000;
/** Decision: "days away" in issue 1947 is at least two days. */
export const MEDIA_DESK_STRIP_AWAY_MS = 2 * 86_400_000;
/** From issue 1947: a strip has at most six panels. */
export const MEDIA_DESK_STRIP_PANELS = 6;

type Shown = MediaDeskPicture | MediaDeskPainting;

function shown(value: unknown): Shown | null {
  if (typeof value !== "object" || value === null) return null;
  const { svg, alt, type, image, madeBy } = value as Record<string, unknown>;
  if (typeof alt !== "string") return null;
  if (typeof svg === "string") return { svg, alt };
  return typeof type === "string" && typeof image === "string" && madeBy === "ai"
    ? { type, image, alt, madeBy }
    : null;
}

/**
 * What a Settings read says of media: each kind's entitlement, the world's pass for the desk and
 * the forms the app named.
 */
export type MediaSettings = Pick<SettingsView, "media" | "forms"> & { mediaPass?: string };

/**
 * Asks the media desk for a picture of each answer. The answer in words is handed back at once,
 * and the picture comes as its own promise, which resolves `null`, never rejects, when media is
 * off, pictures are not allowed by the latest Settings read (no request is made), the desk is
 * down, refuses or is slower than `waitMs`. For an app whose Settings read named `descriptions`, a
 * picture whose description is blank counts as none, so every picture it gets comes with one.
 */
export class MediaDeskPictures {
  readonly #desk: string | undefined;
  readonly #fetch: typeof globalThis.fetch;
  readonly #waitMs: number;
  readonly #paintWaitMs: number;
  #settings: MediaSettings | undefined;
  readonly #history = new AnswerHistory();
  // The painting under way, dropped when the visitor takes another turn.
  #painting: AbortController | undefined;

  constructor(options: MediaDeskPicturesOptions = {}) {
    this.#desk =
      options.deskUrl === undefined || options.deskUrl === null || options.deskUrl.trim() === ""
        ? undefined
        : options.deskUrl;
    // An address that is no URL is refused here, not at the first picture.
    if (this.#desk !== undefined) mediaDeskRoute(this.#desk, "/pictures");
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#waitMs = options.waitMs ?? MEDIA_DESK_PICTURE_WAIT_MS;
    this.#paintWaitMs = options.paintWaitMs ?? MEDIA_DESK_PAINTING_WAIT_MS;
  }

  /**
   * Keeps the latest Settings read, made saying what this app presents. Until one allows pictures,
   * no picture is asked for.
   */
  useSettings(settings: MediaSettings): void {
    this.#settings = settings;
  }

  /**
   * The answer, unchanged and at once, and the picture of it given the visitor's answer before.
   * With `asked`, a look or a return, the desk is asked for a checked painting, and the drawn
   * picture comes instead when it can't give one. A later turn drops a painting not yet come: that
   * turn's picture is then `null`, so a turn gets one picture, never two.
   * Hand it every answer, from the visitor's first: what each showed is remembered for this game
   * and visitor, so nothing shown on an earlier turn is drawn as new. When turns are missing (the
   * app was reloaded, say), nothing is.
   */
  turn(
    answer: PrivateGameAnswer,
    before?: PrivateGameAnswer,
  ): { readonly answer: PrivateGameAnswer; readonly picture: Promise<MediaDeskPicture | null> };
  turn(
    answer: PrivateGameAnswer,
    before: PrivateGameAnswer | undefined,
    asked: MediaDeskAsked,
  ): { readonly answer: PrivateGameAnswer; readonly picture: Promise<Shown | null> };
  turn(
    answer: PrivateGameAnswer,
    before?: PrivateGameAnswer,
    asked?: MediaDeskAsked,
  ): { readonly answer: PrivateGameAnswer; readonly picture: Promise<Shown | null> } {
    this.#painting?.abort();
    this.#painting = undefined;
    const seen = this.#history.add(answer, before);
    return {
      answer,
      picture:
        asked === undefined
          ? this.picture(answer, before, seen)
          : this.#paint(answer, before, seen, asked),
    };
  }

  /**
   * The picture of `answer`, given the answer before and `seen`, the ids every earlier answer
   * showed. Without `seen`, nothing is drawn as new.
   */
  async picture(
    answer: PrivateGameAnswer,
    before?: PrivateGameAnswer,
    seen?: readonly string[],
  ): Promise<MediaDeskPicture | null> {
    const body = deskRequest(answer, before, seen);
    const picture = await this.#ask("/pictures", body, AbortSignal.timeout(this.#waitMs));
    return picture === null || !("svg" in picture) ? null : picture;
  }

  /**
   * Draw this visitor's readNotebook result. For a finished game pass its shared_games
   * ended record from the same visitor. Only an already released account adds a reveal.
   */
  async board(
    notebook: NotebookPage,
    ended?: { readonly id: string; readonly knowledge?: { readonly words: string } },
  ): Promise<MediaDeskPicture | null> {
    const picture = await this.#ask(
      "/pictures",
      { notebook, revealed: ended?.knowledge?.words },
      AbortSignal.timeout(this.#waitMs),
    );
    return picture === null || !("svg" in picture) ? null : picture;
  }

  /**
   * After days away, a strip of up to six panels, one for each of the visitor's own answers in the
   * order the game gave them, each a checked painting or its drawn picture. `null` when the visitor
   * was away less than two days, media or pictures are off, or the desk can't give one.
   */
  async strip(
    panels: readonly PrivateGameAnswer[],
    options: { readonly awayMs: number; readonly before?: PrivateGameAnswer },
  ): Promise<readonly Shown[] | null> {
    if (options.awayMs < MEDIA_DESK_STRIP_AWAY_MS) return null;
    if (panels.length === 0 || panels.length > MEDIA_DESK_STRIP_PANELS) return null;
    const body = { panels, ...(options.before === undefined ? {} : { before: options.before }) };
    const signal = AbortSignal.timeout(this.#paintWaitMs * panels.length);
    const answer = await this.#post("/strips", body, signal);
    if (typeof answer !== "object" || answer === null) return null;
    const list = (answer as Record<string, unknown>).panels;
    if (!Array.isArray(list)) return null;
    const strip = list.map((panel) => this.#shown(panel));
    return strip.every((panel) => panel !== null) ? (strip as Shown[]) : null;
  }

  /**
   * "Show me why": the chain's captions in order, at once, and the desk's comic strip of them. The
   * strip is `null`, never rejects, and the captions stand alone, when nothing happened to the
   * thing, media is off, comic strips are not allowed by the latest Settings read (in these no
   * request is made), or the desk can't give a strip that passed its check.
   */
  showWhy(chain: PrivateGameWhyChain): {
    readonly captions: readonly string[];
    readonly strip: Promise<MediaDeskWhyStrip | null>;
  } {
    const captions = whyPanels(chain).map(({ caption }) => caption);
    return {
      captions,
      strip: captions.length < WHY_PANELS.least ? Promise.resolve(null) : this.#whyStrip(chain),
    };
  }

  async #whyStrip(chain: PrivateGameWhyChain): Promise<MediaDeskWhyStrip | null> {
    const { gameId, guestId, thing, steps } = chain;
    const signal = AbortSignal.timeout(this.#paintWaitMs);
    const body = { chain: { gameId, guestId, thing, steps } };
    const strip = this.#shown(await this.#post("/why-strips", body, signal, "comic_strip"));
    return strip === null || !("madeBy" in strip) ? null : strip;
  }

  async #paint(
    answer: PrivateGameAnswer,
    before: PrivateGameAnswer | undefined,
    seen: readonly string[] | undefined,
    asked: MediaDeskAsked,
  ): Promise<Shown | null> {
    const dropped = new AbortController();
    this.#painting = dropped;
    const body = { ...deskRequest(answer, before, seen), asked };
    const signal = AbortSignal.any([dropped.signal, AbortSignal.timeout(this.#paintWaitMs)]);
    const painting = await this.#ask("/paintings", body, signal);
    if (this.#painting === dropped) this.#painting = undefined;
    if (dropped.signal.aborted) return null;
    return painting ?? (await this.picture(answer, before, seen));
  }

  /** What the desk sent, unless this app takes descriptions and it came without one. */
  #shown(value: unknown): Shown | null {
    const made = shown(value);
    const described = this.#settings?.forms?.includes("descriptions") ?? false;
    return described && made?.alt.trim() === "" ? null : made;
  }

  async #ask(path: `/${string}`, body: object, signal: AbortSignal): Promise<Shown | null> {
    return this.#shown(await this.#post(path, body, signal));
  }

  async #post(
    path: `/${string}`,
    body: object,
    signal: AbortSignal,
    kind: "picture" | "comic_strip" = "picture",
  ): Promise<unknown> {
    const pass = this.#settings?.media[kind].allowed ? this.#settings.mediaPass : undefined;
    if (this.#desk === undefined || pass === undefined) return null;
    try {
      const response = await this.#fetch(mediaDeskRoute(this.#desk, path), {
        method: "POST",
        headers: { authorization: `Bearer ${pass}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });
      if (!response.ok) return null;
      return (await response.json()) as unknown;
    } catch {
      return null;
    }
  }
}
