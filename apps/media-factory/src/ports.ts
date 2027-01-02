import type { ShadowDecider } from "@clockgrove/application";

export type { ShadowDecider };

import type { StockVoice } from "./radio/voices.js";

export type MediaKind = "photo" | "sound";
/** Decision: an iPhone 48 MP HEIC is under 25 MB, a 5-minute voice memo under 10 MB. */
export const MAX_BYTES: Readonly<Record<MediaKind, number>> = {
  photo: 25 * 1024 * 1024,
  sound: 10 * 1024 * 1024,
};
export type WorldMode = "invited" | "open";
/** What the world's bringing rules let the factory keep of an item: its file, or only its words. */
export type MediaKeep = "file" | "words";
/**
 * The world author's optional filters, passed to each check from the pack's bringing
 * rules. `words` is the author's own bad-language list, or null when that filter is off.
 */
export interface MediaFilters {
  readonly violence: boolean;
  readonly hate: boolean;
  readonly words: readonly string[] | null;
}
export interface CallOptions {
  readonly signal: AbortSignal;
}
/** Every paid call reports what it cost, in millionths of a US dollar; 0 when free. */
export interface Costed {
  readonly costMicrousd: number;
}
/** The size of one call's input: its bytes, and for a recording its length in seconds. */
export interface CallSize {
  readonly bytes: number;
  readonly durationS?: number;
}
/**
 * A paid adapter states the most one call can cost, from the size of its input and the output
 * limit it sends. While a budget is set the factory reserves that much before each call and never
 * calls an adapter that states no maximum.
 */
export interface CostCeiling {
  /** The most provider calls one use may make; absent, it is one call. */
  readonly calls?: number;
  /** Its maker counts each call on the bill as it goes out; absent, a use counts all its calls. */
  readonly billed?: true;
  maxCostMicrousd?(size: CallSize): number | undefined;
}
/** A region as fractions of the image's width and height, 0..1, origin top-left. */
export interface Box {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}
export type MatchResult = { readonly status: "clear" } | { readonly status: "match" };
/** A connected known-image adapter must be ready to admit photos. A failure throws. */
export interface KnownImageMatcher extends CostCeiling {
  readonly ready: boolean;
  match(bytes: Uint8Array, options: CallOptions): Promise<MatchResult & Costed>;
  /** The partner's reporting path for a match; the factory passes no content. */
  report(match: { readonly world: string; readonly at: string }): Promise<void>;
}
export interface ImageFindings {
  /** Nudity or sexual content, at any age. */
  readonly sexualContent: boolean;
  readonly bankCard: boolean;
  /** Passport, ID card or driving licence. */
  readonly idDocument: boolean;
  /** A child is shown. */
  readonly child: boolean;
  /** Violence, gore or a weapon used on someone; refused only when the world's filter is on. */
  readonly violence: boolean;
  /** A hate symbol; refused only when the world's hate filter is on. */
  readonly hateSymbol: boolean;
  readonly faces: readonly Box[];
  readonly plates: readonly Box[];
  /** Readable text lines in the image. */
  readonly text: readonly string[];
}
/** Sees only the cleaned JPEG. A failure throws. */
export interface ImageClassifier extends CostCeiling {
  classify(
    jpeg: Uint8Array,
    options: CallOptions,
  ): Promise<{ readonly findings: ImageFindings } & Costed>;
}
/** `maxCostMicrousd` covers any `instructions` up to `MAX_INSTRUCTION_BYTES`. */
export interface Describer extends CostCeiling {
  describe(
    jpeg: Uint8Array,
    options: CallOptions & { readonly instructions: string },
  ): Promise<{ readonly text: string } & Costed>;
}
/** Exclusive UTF-16 end offset in the screened words, start and end in milliseconds. */
export type TranscriptTimes = readonly (readonly [number, number, number])[];

export interface Transcriber extends CostCeiling {
  transcribe(
    m4a: Uint8Array,
    options: CallOptions,
  ): Promise<{ readonly text: string; readonly times?: TranscriptTimes } & Costed>;
}

export { DEFAULT_READER } from "@clockgrove/contracts";
/** A picture or sound in memory. */
export interface MadeMedia {
  readonly bytes: Uint8Array;
  readonly mediaType: string;
}
/** A picture a making call follows: `piece` for identity, `style` for rendering, `layout` for places. */
export interface MakeReference extends MadeMedia {
  readonly role: "piece" | "style" | "layout";
  readonly label?: string;
}
export type MakeKind = "image" | "sound-effect" | "ambience" | "music";
export interface MakeRequest {
  readonly kind: MakeKind;
  readonly prompt: string;
  readonly style?: string;
  readonly references?: readonly MakeReference[];
  readonly size?: string;
  readonly seed?: number;
  readonly durationS?: number;
}
/** A second model reads `picture` into a form; `decode` turns its JSON answer into that form. */
export interface ReadRequest<T> {
  readonly picture: MadeMedia;
  readonly prompt: string;
  readonly maxOutputTokens: number;
  readonly decode: (value: unknown) => T;
}
/** What a making call cost: µUSD, or `"unknown"` when no receipt came back. */
export type MakeCost = number | "unknown";
export type MakeFailure = "invalid" | "cap" | "aborted" | "provider" | "output";
export type MakeAnswer<T> =
  | { readonly ok: true; readonly value: T; readonly costMicrousd: MakeCost }
  | { readonly ok: false; readonly error: MakeFailure; readonly costMicrousd: MakeCost };
/** One line of a radio play: who says it, its words, the stock voice that speaks it, and how. */
export interface SpeechLine {
  readonly speaker: string;
  readonly words: string;
  readonly voice: StockVoice;
  /** How the line is said, in plain words; only for a voice whose model takes a delivery. */
  readonly delivery?: string;
}
/** A spoken line: WAV bytes, and when it starts in gapless playback of the lines in order. */
export interface SpokenLine extends MadeMedia {
  readonly speaker: string;
  readonly words: string;
  readonly offset: number;
  readonly durationS: number;
}
/** What hearing a spoken line back found: its words exactly, others, or nothing clear. */
export type LineCheck = "pass" | "mismatch" | "unclear";
/**
 * Makes a picture, a sound or speech, has a second model read a picture, and checks a spoken line
 * against its script. The reader is never the painter. Each call is one attempt that costs at most
 * `maxCostMicrousd` for its kind (for speech, per line); a call that aborts stops waiting. The
 * adapter logs nothing it was given.
 */
export interface Maker {
  readonly painter?: string;
  readonly painterOptions?: import("../../../infra/media-factory.js").PainterOptions;
  readonly reader?: string;
  /** Whether speech and the line check are set; without both no line is spoken. */
  readonly speaks: boolean;
  /** Route-specific UTF-8 limit per line, when tighter than the speech check. */
  maxSpeechBytes?(model: string): number | undefined;
  maxCostMicrousd(call: MakeKind | "read" | "speech" | "check"): number;
  make(request: MakeRequest, options: CallOptions): Promise<MakeAnswer<MadeMedia>>;
  read<T>(request: ReadRequest<T>, options: CallOptions): Promise<MakeAnswer<T | null>>;
  speak(lines: readonly SpeechLine[], options: CallOptions): Promise<MakeAnswer<SpokenLine[]>>;
  checkLine(line: SpokenLine, options: CallOptions): Promise<MakeAnswer<LineCheck>>;
}
/**
 * One sound in a mix: `file` names its bytes and `start` is in seconds. A sound part's `name` is
 * the fact it stands for; a speech part's `speaker` and `words` are its line. `pan` is −1 (left)
 * to 1 (right), independent of the front/back or vertical cue. `distanceM` from 1, which halves the level at 2.
 */
export type MixPart = {
  readonly id: string;
  readonly file: string;
  readonly start: number;
  readonly pan?: number;
  readonly direction?: "front" | "back" | "above" | "below";
  readonly distanceM?: number;
} & (
  | { readonly role: "bed" | "effect"; readonly name: string }
  | { readonly role: "speech"; readonly speaker: string; readonly words: string }
);
/** One entry of a clip's transcript: a sound by its name, or a line by its speaker and words. */
export type MixLine = { readonly id: string; readonly start: number; readonly end: number } & (
  | { readonly name: string }
  | { readonly speaker: string; readonly words: string }
);
/** A mixed clip and, per part, when it sounds and what it is. */
export interface MixedClip extends MadeMedia {
  readonly transcript: readonly MixLine[];
  /** The IPTC digital source type the mixer records for the clip. */
  readonly source: string;
}
/**
 * Mixes sounds the caller holds into one clip, locally and free. The same parts and bytes always
 * give the same clip. `seconds` measures how long one sound file plays; `cut` gives its first
 * `seconds` as WAV.
 */
export interface Mixer {
  mix(
    parts: readonly MixPart[],
    files: ReadonlyMap<string, Uint8Array>,
    options: CallOptions,
  ): Promise<MixedClip>;
  seconds(bytes: Uint8Array, options: CallOptions): Promise<number>;
  cut(bytes: Uint8Array, seconds: number, options: CallOptions): Promise<Uint8Array>;
}
/** The factory's answer to a making call: the maker's, or why the factory made no call. */
export type Making<T> =
  | MakeAnswer<T>
  | {
      readonly ok: false;
      /**
       * `off`: making is not turned on, or the factory is closing. `budget`: the owner's budget can't
       * cover the call, or its reservation couldn't be saved; no call went out. `player-media`: a reference or picture is a file a player sent.
       * `cancelled`: the caller's signal aborted; any late result was dropped.
       */
      readonly error: "off" | "budget" | "player-media" | "cancelled";
      readonly costMicrousd: MakeCost;
    };

/** The engine's judge, with the most one of its calls can cost (the gateway's reservation). */
export interface Judge extends ShadowDecider, CostCeiling {}
export const MAX_INSTRUCTION_BYTES = 2048;

/** A painting kept for the moment it shows, by that moment's digest. */
export interface StoredPainting extends MadeMedia {}
/**
 * A shelf in the owner's kept store: paintings and radio plays that passed their checks under the
 * digest of the moment they cover, and made sounds under the digest of what they sound like, so
 * asking again returns the kept one without another call.
 */
export interface PaintingShelf {
  read(moment: string): Promise<StoredPainting | undefined>;
  put(moment: string, painting: StoredPainting): Promise<void>;
}
