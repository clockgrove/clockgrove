import {
  INGESTION_AUDIO_CHUNK_MAX_DURATION_MS,
  INGESTION_AUDIO_MAX_DURATION_MS,
  INGESTION_CHUNK_MAX_CHARACTERS,
  INGESTION_MAX_SOURCE_BYTES,
  type IngestionMediaType,
} from "@clockgrove/contracts";
/** The application-owned transcription seam; provider adapters satisfy it structurally. */
export interface IngestionTranscriptWord {
  readonly text: string;
  readonly startMs: number;
  readonly endMs: number;
}
interface IngestionSpace {
  readonly tenantId: string;
  readonly worldId: string;
  readonly timelineId: string;
  readonly spaceId: string;
}
export interface IngestionTranscriptionPort {
  transcribe(request: {
    readonly audio: Uint8Array;
    readonly mediaType: "audio/ogg" | "audio/mp4";
    readonly durationMs: number;
    /** The submitting principal (issue 270); the runtime derives its vendor safety identifier. */
    readonly principal?: { readonly tenantId: string; readonly principalId: string };
    /** The space the source was sent to, whose budgets the call spends. */
    readonly scope?: IngestionSpace;
  }): Promise<{
    readonly model: string;
    readonly version: string;
    readonly words: readonly IngestionTranscriptWord[];
  }>;
}

/** Durable provider-neutral word timing. Only a completed validated result is recorded. */
export function decodeIngestionTranscript(value: unknown): readonly IngestionTranscriptWord[] {
  if (
    !Array.isArray(value) ||
    new TextEncoder().encode(JSON.stringify(value)).byteLength > INGESTION_MAX_SOURCE_BYTES
  )
    throw new Error("invalid transcription");
  let previousStart = 0;
  return value.map((word: unknown) => {
    if (word === null || typeof word !== "object") throw new Error("invalid transcription");
    const item = word as Record<string, unknown>;
    if (
      Object.keys(item).some((key) => !["text", "startMs", "endMs"].includes(key)) ||
      typeof item.text !== "string" ||
      !item.text.trim() ||
      item.text.includes("\u0000") ||
      [...item.text].length > INGESTION_CHUNK_MAX_CHARACTERS ||
      typeof item.startMs !== "number" ||
      !Number.isSafeInteger(item.startMs) ||
      item.startMs < previousStart ||
      typeof item.endMs !== "number" ||
      !Number.isSafeInteger(item.endMs) ||
      item.endMs < item.startMs ||
      item.endMs > INGESTION_AUDIO_MAX_DURATION_MS ||
      item.endMs - item.startMs > INGESTION_AUDIO_CHUNK_MAX_DURATION_MS
    )
      throw new Error("invalid transcription");
    previousStart = item.startMs;
    return { text: item.text.trim(), startMs: item.startMs, endMs: item.endMs };
  });
}

/**
 * Page texts of a PDF, in page order, from a pinned library behind this port (the runtime's adapter;
 * the application imports no PDF code). The same bytes and version always give the same texts.
 */
export interface IngestionPdfExtractor {
  readonly name: string;
  readonly version: string;
  pages(bytes: Uint8Array): Promise<readonly string[]>;
}

/** The text extractor of `text/plain` and `text/markdown` sources: the UTF-8 bytes themselves. */
export const INGESTION_TEXT_EXTRACTOR = { name: "clockgrove-utf8", version: "1" } as const;

/** One extracted text a chunk's byte range points into: the source itself, or one PDF page's text. */
export interface IngestionExtractedPage {
  /** 1-based PDF page; absent for a text source, whose ranges are into the source bytes. */
  readonly page?: number;
  readonly bytes: Uint8Array;
}

export interface IngestionExtraction {
  readonly extractor: string;
  readonly extractorVersion: string;
  readonly pages: readonly IngestionExtractedPage[];
  readonly transcript?: readonly IngestionTranscriptWord[];
}

const utf8 = new TextEncoder();

/** Extracts a stored source by its declared media type. */
export async function extractIngestionSource(
  mediaType: IngestionMediaType,
  bytes: Uint8Array,
  pdf: IngestionPdfExtractor,
  transcription?: IngestionTranscriptionPort,
  durationMs?: number,
  principal?: { readonly tenantId: string; readonly principalId: string },
  scope?: IngestionSpace,
): Promise<IngestionExtraction> {
  if (mediaType === "audio/ogg" || mediaType === "audio/mp4") {
    if (transcription === undefined) throw new Error("transcription_unavailable");
    if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs <= 0)
      throw new Error("invalid audio duration");
    const result = await transcription.transcribe({
      audio: bytes,
      mediaType,
      durationMs,
      ...(principal === undefined ? {} : { principal }),
      ...(scope === undefined ? {} : { scope }),
    });
    const transcript = decodeIngestionTranscript(result.words);
    if (transcript.some((word) => word.endMs > durationMs))
      throw new Error("invalid transcription timestamp");
    return {
      extractor: result.model,
      extractorVersion: result.version,
      transcript,
      pages: [{ bytes: utf8.encode(transcript.map((word) => word.text).join(" ")) }],
    };
  }
  if (mediaType !== "application/pdf")
    return {
      extractor: INGESTION_TEXT_EXTRACTOR.name,
      extractorVersion: INGESTION_TEXT_EXTRACTOR.version,
      pages: [{ bytes }],
    };
  const texts = await pdf.pages(bytes);
  return {
    extractor: pdf.name,
    extractorVersion: pdf.version,
    pages: texts.map((text, index) => ({ page: index + 1, bytes: utf8.encode(text) })),
  };
}

/** A chunk's place in its extracted text, before its row is written. */
export interface IngestionChunkSpan {
  readonly startMs?: number;
  readonly endMs?: number;
  readonly page?: number;
  /** UTF-8 byte offsets into the page's (or text source's) bytes: `[byteStart, byteEnd)`. */
  readonly byteStart: number;
  readonly byteEnd: number;
  readonly content: string;
  /** Non-whitespace code points of `content`: what the chunk covers. */
  readonly characters: number;
}

export interface IngestionChunking {
  readonly chunks: readonly IngestionChunkSpan[];
}

const WHITESPACE = /\s/u;

/** Whether the code unit at `index` is `\s` whitespace; ASCII without a regular expression. */
function isWhitespace(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  if (code < 0x80) return code === 0x20 || (code >= 0x09 && code <= 0x0d);
  return WHITESPACE.test(text[index] as string);
}

/** Non-whitespace code points of `text.slice(start, end)`. */
function nonWhitespace(text: string, start = 0, end = text.length): number {
  let count = 0;
  for (let index = start; index < end; index += 1) {
    const code = text.charCodeAt(index);
    // A low surrogate ends a code point its high surrogate already counted.
    if ((code < 0xdc00 || code > 0xdfff) && !isWhitespace(text, index)) count += 1;
  }
  return count;
}

/** UTF-8 length of one UTF-16 code unit, a surrogate pair counting 4 at its high half. */
function unitBytes(code: number): number {
  if (code < 0x80) return 1;
  if (code < 0x800) return 2;
  if (code >= 0xd800 && code <= 0xdbff) return 4;
  if (code >= 0xdc00 && code <= 0xdfff) return 0;
  return 3;
}

interface Paragraph {
  /** UTF-16 indexes into the page text. */
  readonly start: number;
  readonly end: number;
}

/** Maximal runs of lines that are not blank (whitespace only), trimmed of surrounding whitespace. */
function paragraphs(text: string): Paragraph[] {
  const found: Paragraph[] = [];
  let start = -1;
  let end = -1;
  let lineStart = 0;
  while (lineStart <= text.length) {
    let lineEnd = text.indexOf("\n", lineStart);
    if (lineEnd === -1) lineEnd = text.length;
    const line = text.slice(lineStart, lineEnd);
    const lead = line.search(/\S/u);
    if (lead === -1) {
      if (start !== -1) found.push({ start, end });
      start = -1;
    } else {
      if (start === -1) start = lineStart + lead;
      end = lineStart + line.trimEnd().length;
    }
    lineStart = lineEnd + 1;
  }
  if (start !== -1) found.push({ start, end });
  return found;
}

/** Code points in `text.slice(start, end)`. */
function codePoints(text: string, start: number, end: number): number {
  let count = 0;
  for (let index = start; index < end; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0xdc00 || code > 0xdfff) count += 1;
  }
  return count;
}

/**
 * Cuts a paragraph longer than the limit into pieces of at most `limit` code points: each at the last
 * whitespace before the limit, else at the limit (never inside a surrogate pair).
 */
function pieces(text: string, paragraph: Paragraph, limit: number): Paragraph[] {
  const out: Paragraph[] = [];
  let start = paragraph.start;
  while (start < paragraph.end) {
    let index = start;
    let points = 0;
    let lastSpace = -1;
    while (index < paragraph.end && points < limit) {
      const code = text.charCodeAt(index);
      if (index > start && isWhitespace(text, index)) lastSpace = index;
      index += code >= 0xd800 && code <= 0xdbff ? 2 : 1;
      points += 1;
    }
    if (index >= paragraph.end) {
      out.push({ start, end: paragraph.end });
      break;
    }
    const cut = lastSpace > start ? lastSpace : index;
    out.push({ start, end: text.slice(start, cut).trimEnd().length + start });
    start = cut;
    while (start < paragraph.end && isWhitespace(text, start)) start += 1;
  }
  return out;
}

/** Non-whitespace code points of every extracted text: the coverage denominator. */
export function ingestionExtractableCharacters(extraction: IngestionExtraction): number {
  // A leading byte order mark stays in the text (as whitespace), so offsets count its bytes.
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let count = 0;
  for (const page of extraction.pages) count += nonWhitespace(decoder.decode(page.bytes));
  return count;
}

/**
 * Splits each extracted text into chunks of at most `INGESTION_CHUNK_MAX_CHARACTERS` code points on
 * paragraph boundaries, deterministically: paragraphs are packed in order while the span from the
 * first's start to the last's end fits; a longer paragraph is cut into pieces of its own. A paragraph
 * holding U+0000, which PostgreSQL text cannot store, is left out and stays uncovered.
 */
export function chunkIngestionExtraction(extraction: IngestionExtraction): IngestionChunking {
  if (extraction.transcript !== undefined) return chunkTranscript(extraction.transcript);
  // A leading byte order mark stays in the text (as whitespace), so byte offsets count its bytes.
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const limit = INGESTION_CHUNK_MAX_CHARACTERS;
  const chunks: IngestionChunkSpan[] = [];
  for (const page of extraction.pages) {
    const text = decoder.decode(page.bytes);
    const spans: Paragraph[] = [];
    let open: Paragraph | undefined;
    for (const paragraph of paragraphs(text)) {
      if (text.slice(paragraph.start, paragraph.end).includes("\u0000")) {
        if (open !== undefined) spans.push(open);
        open = undefined;
        continue;
      }
      if (codePoints(text, paragraph.start, paragraph.end) > limit) {
        if (open !== undefined) spans.push(open);
        open = undefined;
        spans.push(...pieces(text, paragraph, limit));
        continue;
      }
      if (open !== undefined && codePoints(text, open.start, paragraph.end) <= limit) {
        open = { start: open.start, end: paragraph.end };
        continue;
      }
      if (open !== undefined) spans.push(open);
      open = paragraph;
    }
    if (open !== undefined) spans.push(open);
    // One pass over the text turns UTF-16 indexes into UTF-8 byte offsets.
    let index = 0;
    let offset = 0;
    const advance = (to: number) => {
      for (; index < to; index += 1) offset += unitBytes(text.charCodeAt(index));
      return offset;
    };
    for (const span of spans) {
      const content = text.slice(span.start, span.end);
      chunks.push({
        ...(page.page === undefined ? {} : { page: page.page }),
        byteStart: advance(span.start),
        byteEnd: advance(span.end),
        content,
        characters: nonWhitespace(text, span.start, span.end),
      });
    }
  }
  return { chunks };
}

/** Packs complete timed words; byte ranges point into the recorded words joined by single spaces. */
function chunkTranscript(words: readonly IngestionTranscriptWord[]): IngestionChunking {
  const chunks: IngestionChunkSpan[] = [];
  let open: { content: string; startMs: number; endMs: number; byteStart: number } | undefined;
  let offset = 0;
  const flush = () => {
    if (open !== undefined)
      chunks.push({
        ...open,
        byteEnd: open.byteStart + utf8.encode(open.content).length,
        characters: nonWhitespace(open.content),
      });
    open = undefined;
  };
  for (const word of words) {
    const combined = open === undefined ? word.text : `${open.content} ${word.text}`;
    if (
      open !== undefined &&
      (Math.max(word.endMs, open.endMs) - open.startMs > INGESTION_AUDIO_CHUNK_MAX_DURATION_MS ||
        [...combined].length > INGESTION_CHUNK_MAX_CHARACTERS)
    )
      flush();
    open =
      open === undefined
        ? { content: word.text, startMs: word.startMs, endMs: word.endMs, byteStart: offset }
        : { ...open, content: combined, endMs: Math.max(open.endMs, word.endMs) };
    offset += utf8.encode(word.text).length + 1;
  }
  flush();
  return { chunks };
}
