import type { IngestionTranscriptionPort } from "@clockgrove/application";
import {
  INGESTION_AUDIO_MAX_DURATION_MS,
  IngestionAudioTooLongError,
  type IngestionMediaType,
  IngestionMediaTypeError,
} from "@clockgrove/contracts";
import { type IAudioMetadata, parseBuffer, parseFromTokenizer, TrackType } from "music-metadata";
import { fromBuffer } from "strtok3";

/** Verifies the actual audio bytes and returns their playable duration in milliseconds. */
export async function validateIngestionAudio(
  mediaType: IngestionMediaType,
  source: Uint8Array,
): Promise<number | undefined> {
  if (mediaType !== "audio/ogg" && mediaType !== "audio/mp4") return;
  const options = { duration: true, skipCovers: true };
  let metadata: IAudioMetadata;
  try {
    if (mediaType === "audio/ogg") {
      // Force a forward pass so an end marker before the end of the upload is observable.
      const tokenizer = fromBuffer(source);
      Object.assign(tokenizer.fileInfo, { size: undefined, mimeType: mediaType });
      metadata = await parseFromTokenizer(tokenizer, options);
      if (tokenizer.position !== source.length)
        throw new IngestionMediaTypeError("trailing Ogg stream");
      // The parser reads recordings that follow each other in one file as one long recording.
      if (isChained(source)) throw new IngestionMediaTypeError("more than one Ogg recording");
    } else {
      metadata = await parseBuffer(source, { mimeType: mediaType, size: source.length }, options);
    }
  } catch {
    throw new IngestionMediaTypeError("invalid voice memo");
  }
  return voiceMemoDuration(mediaType, metadata);
}

/** Whether a stream starts after another's data: the streams of one recording all start before any data. */
function isChained(ogg: Uint8Array): boolean {
  let data = false;
  // A page is a header of 27 bytes, whose last says how many segment sizes follow, then the segments.
  for (let at = 0; at + 27 <= ogg.length; ) {
    const starts = (ogg[at + 5]! & 2) !== 0;
    if (starts && data) return true;
    data ||= !starts;
    const sizes = ogg.subarray(at + 27, at + 27 + ogg[at + 26]!);
    at += 27 + sizes.length + sizes.reduce((total, size) => total + size, 0);
  }
  return false;
}

/** Admits one complete supported track and bounds citations to its presentation. */
export function voiceMemoDuration(
  mediaType: "audio/ogg" | "audio/mp4",
  metadata: IAudioMetadata,
): number {
  if (
    mediaType === "audio/ogg" &&
    metadata.quality.warnings.some(
      ({ message }) =>
        message.startsWith("End-of-stream reached before reaching last page in Ogg stream") ||
        message.startsWith("Corrupt Ogg content"),
    )
  )
    throw new IngestionMediaTypeError("incomplete Ogg stream");
  const { format } = metadata;
  const [track] = format.trackInfo;
  if (format.trackInfo.length !== 1 || track?.type !== TrackType.audio || format.hasVideo)
    throw new IngestionMediaTypeError("expected a single audio track");
  const validCodec =
    mediaType === "audio/ogg"
      ? format.container === "Ogg" && track.codecName === "Opus"
      : track.codecId === "mp4a" && track.codecName?.includes("AAC");
  const duration = track.duration;
  // MP4 presentation time can exclude encoder priming or padding on the encoded track.
  const presentation = format.containerDuration ?? duration;
  if (
    !validCodec ||
    (format.duration !== undefined &&
      (!Number.isFinite(format.duration) || format.duration <= 0)) ||
    duration === undefined ||
    !Number.isFinite(duration) ||
    duration <= 0 ||
    presentation === undefined ||
    !Number.isFinite(presentation) ||
    presentation <= 0
  )
    throw new IngestionMediaTypeError("expected Ogg Opus or MP4 AAC with a known duration");
  if (
    Math.max(duration, format.duration ?? 0, presentation) * 1000 >
    INGESTION_AUDIO_MAX_DURATION_MS
  )
    throw new IngestionAudioTooLongError();
  return presentation * 1000;
}

/** The local no-credential route describes at most the first second of playback. */
export const scriptedVoiceMemo: IngestionTranscriptionPort = {
  async transcribe({ durationMs }) {
    return {
      model: "scripted-transcription",
      version: "1",
      words: [
        { text: "Scripted voice memo.", startMs: 0, endMs: Math.min(1000, Math.floor(durationMs)) },
      ],
    };
  },
};
