import {
  type BoundingBox,
  DetectFacesCommand,
  DetectLabelsCommand,
  DetectModerationLabelsCommand,
  DetectTextCommand,
  RekognitionClient,
  type RekognitionClientConfig,
} from "@aws-sdk/client-rekognition";
import type { Box, ImageClassifier } from "../ports.js";

// Rekognition's own default when MinConfidence is left out (DetectModerationLabels, DetectLabels).
// Fixed: a higher floor would hide findings the desk must refuse, so no setting changes it.
const MIN_CONFIDENCE = 50;

// List price per image, Group 2 APIs (DetectModerationLabels, DetectFaces, DetectLabels,
// DetectText), first tier of 1 million images a month, US East:
// https://aws.amazon.com/rekognition/pricing/ ($0.001). All four calls are Group 2.
export const REKOGNITION_GROUP_2_MICROUSD_PER_IMAGE = 1000;

// Moderation taxonomy v7 names for nudity and sexual content, at level 1 or 2; a level-3 label
// carries one of the level-2 names as its parent:
// https://docs.aws.amazon.com/rekognition/latest/dg/moderation.html. "Kissing on the Lips" and
// "Swimwear or Underwear" are not nudity and are left out.
const SEXUAL_LABELS = new Set([
  "Explicit",
  "Explicit Nudity",
  "Explicit Sexual Activity",
  "Sex Toys",
  "Non-Explicit Nudity",
  "Obstructed Intimate Parts",
]);

// Names from the DetectLabels supported-label list:
// https://docs.aws.amazon.com/rekognition/latest/dg/labels.html
const PLATE_LABEL = "License Plate";
const BANK_CARD_LABELS = new Set(["Credit Card"]);
const ID_DOCUMENT_LABELS = new Set(["Id Cards", "Passport", "Driving License"]);

const ADULT_AGE = 18;

/**
 * A missing coordinate is never read as zero: it comes back NaN, and an open world refuses a face
 * or plate it can't place.
 */
const UNLOCATED: Box = { left: Number.NaN, top: Number.NaN, width: Number.NaN, height: Number.NaN };

function box(b: BoundingBox | undefined): Box {
  return {
    left: b?.Left ?? Number.NaN,
    top: b?.Top ?? Number.NaN,
    width: b?.Width ?? Number.NaN,
    height: b?.Height ?? Number.NaN,
  };
}

/**
 * Builds its own SDK client with one attempt per request (`maxAttempts: 1`): a retry after a lost
 * answer can be billed twice, past the reservation. It takes credentials, a region and, for tests,
 * a transport; no ready-made client and no retry setting.
 */
export function rekognitionClassifier(options: {
  readonly region: string;
  readonly credentials: NonNullable<RekognitionClientConfig["credentials"]>;
  readonly requestHandler?: RekognitionClientConfig["requestHandler"];
}): ImageClassifier {
  const client = new RekognitionClient({
    region: options.region,
    credentials: options.credentials,
    maxAttempts: 1,
    ...(options.requestHandler ? { requestHandler: options.requestHandler } : {}),
  });
  const minConfidence = MIN_CONFIDENCE;
  return {
    maxCostMicrousd: () => 4 * REKOGNITION_GROUP_2_MICROUSD_PER_IMAGE,
    async classify(jpeg, { signal }) {
      signal.throwIfAborted();
      const send = { abortSignal: signal };
      const Image = { Bytes: jpeg };
      const [moderation, faces, labels, text] = await Promise.all([
        client.send(
          new DetectModerationLabelsCommand({ Image, MinConfidence: minConfidence }),
          send,
        ),
        client.send(new DetectFacesCommand({ Image, Attributes: ["AGE_RANGE"] }), send),
        client.send(new DetectLabelsCommand({ Image, MinConfidence: minConfidence }), send),
        client.send(new DetectTextCommand({ Image }), send),
      ]);
      const labelNames = new Set((labels.Labels ?? []).map((label) => label.Name));
      const faceDetails = faces.FaceDetails ?? [];
      return {
        findings: {
          sexualContent: (moderation.ModerationLabels ?? []).some(
            (label) =>
              SEXUAL_LABELS.has(label.Name ?? "") || SEXUAL_LABELS.has(label.ParentName ?? ""),
          ),
          bankCard: [...BANK_CARD_LABELS].some((name) => labelNames.has(name)),
          idDocument: [...ID_DOCUMENT_LABELS].some((name) => labelNames.has(name)),
          // A range is read conservatively: a face that may be under 18 counts as a child.
          child: faceDetails.some((face) => (face.AgeRange?.Low ?? 0) < ADULT_AGE),
          faces: faceDetails.map((face) => box(face.BoundingBox)),
          plates: (labels.Labels ?? [])
            .filter((label) => label.Name === PLATE_LABEL)
            .flatMap((label) =>
              (label.Instances ?? []).length === 0
                ? [UNLOCATED]
                : (label.Instances ?? []).map((instance) => box(instance.BoundingBox)),
            ),
          text: (text.TextDetections ?? [])
            .filter((detection) => detection.Type === "LINE" && detection.DetectedText)
            .map((detection) => detection.DetectedText ?? ""),
        },
        costMicrousd: 4 * REKOGNITION_GROUP_2_MICROUSD_PER_IMAGE,
      };
    },
  };
}
