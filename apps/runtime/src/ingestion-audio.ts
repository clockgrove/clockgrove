import {
  INGESTION_AUDIO_MAX_DURATION_MS,
  IngestionAudioTooLongError,
  IngestionMediaTypeError,
  type IngestionRequestInput,
} from "@clockgrove/contracts";
import { parseBuffer } from "music-metadata";

/** Verifies the actual audio bytes before a request, artifact or provider call can be created. */
export async function validateIngestionAudio(input: IngestionRequestInput): Promise<void> {
  if (input.mediaType !== "audio/ogg" && input.mediaType !== "audio/mp4") return;
  let format: Awaited<ReturnType<typeof parseBuffer>>["format"];
  try {
    ({ format } = await parseBuffer(
      input.source,
      { mimeType: input.mediaType, size: input.source.length },
      { duration: true, skipCovers: true },
    ));
  } catch {
    throw new IngestionMediaTypeError("invalid voice memo");
  }
  const valid =
    input.mediaType === "audio/ogg"
      ? format.container === "Ogg" && format.codec === "Opus"
      : format.trackInfo?.some(
          (track) => track.codecId === "mp4a" && track.codecName?.includes("AAC"),
        );
  if (!valid || format.hasVideo || !Number.isFinite(format.duration) || (format.duration ?? 0) <= 0)
    throw new IngestionMediaTypeError("expected Ogg Opus or MP4 AAC with a known duration");
  if (
    Math.max(format.duration ?? 0, format.containerDuration ?? 0) * 1000 >
    INGESTION_AUDIO_MAX_DURATION_MS
  )
    throw new IngestionAudioTooLongError();
  if (input.mediaType === "audio/mp4" && format.trackInfo?.length !== 1)
    throw new IngestionMediaTypeError("expected a single AAC audio track");
}
