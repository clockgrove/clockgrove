export type { ShadowDecider } from "@clockgrove/application";

import type { RefusalCategory } from "./refusals.js";

export type MediaKind = "photo" | "sound";
export type WorldMode = "invited" | "open";
export interface CallOptions {
  readonly signal: AbortSignal;
}
/** Every paid call reports what it cost, in millionths of a US dollar; 0 when free. */
export interface Costed {
  readonly costMicrousd: number;
}
/** A region as fractions of the image's width and height, 0..1, origin top-left. */
export interface Box {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}
export type MatchResult = { readonly status: "clear" } | { readonly status: "match" };
/** The known-illegal-image adapter. `ready` false: the desk accepts no photos. A failure throws. */
export interface KnownImageMatcher {
  readonly ready: boolean;
  match(bytes: Uint8Array, options: CallOptions): Promise<MatchResult & Costed>;
  /** The partner's reporting path for a match; the desk passes no content. */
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
  readonly faces: readonly Box[];
  readonly plates: readonly Box[];
  /** Readable text lines in the image. */
  readonly text: readonly string[];
}
/** Sees only the cleaned JPEG. A failure throws. */
export interface ImageClassifier {
  classify(
    jpeg: Uint8Array,
    options: CallOptions,
  ): Promise<{ readonly findings: ImageFindings } & Costed>;
}
export interface Describer {
  describe(
    jpeg: Uint8Array,
    options: CallOptions & { readonly instructions: string },
  ): Promise<{ readonly text: string } & Costed>;
}
export interface Transcriber {
  transcribe(m4a: Uint8Array, options: CallOptions): Promise<{ readonly text: string } & Costed>;
}

export interface KeptItem {
  readonly id: string;
  readonly kind: MediaKind;
  readonly contentType: "image/jpeg" | "audio/mp4";
}
export interface Keeper {
  keep(kind: MediaKind, bytes: Uint8Array): Promise<KeptItem>;
  link(id: string): Promise<{ readonly url: string; readonly expiresInS: number }>;
  erase(id: string): Promise<void>;
}
export interface DeskCounts {
  readonly held: number;
  readonly passed: number;
  readonly matched: number;
  readonly refused: Readonly<Partial<Record<RefusalCategory, number>>>;
}
export interface Appeal {
  readonly id: string;
  readonly refusal: string;
  readonly world: string;
  readonly sender: string;
  readonly category: RefusalCategory;
  readonly mode: WorldMode;
  readonly at: string;
  readonly status: "open" | "upheld" | "overturned";
}
export interface LedgerState {
  readonly counts: DeskCounts;
  readonly spentMicrousd: number;
  readonly appeals: readonly Appeal[];
}
export interface Ledger {
  load(): Promise<LedgerState | undefined>;
  save(state: LedgerState): Promise<void>;
}
