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
// Fixed: a higher floor would hide findings the factory must refuse, so no setting changes it.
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

// Moderation taxonomy v7 names for violence and for hate symbols, matched by name or parent as
// above (https://docs.aws.amazon.com/rekognition/latest/dg/moderation.html); "Graphic Violence" is
// the earlier taxonomy's name. Refused only when the world's filter is on.
const VIOLENCE_LABELS = new Set([
  "Violence",
  "Graphic Violence",
  "Physical Violence",
  "Weapon Violence",
  "Blood & Gore",
  "Explosions and Blasts",
]);
const HATE_SYMBOL_LABELS = new Set(["Hate Symbols", "Nazi Party", "White Supremacy", "Extremist"]);

/** Whether a label, or its parent, is one of `names`. */
function moderated(
  labels: readonly {
    readonly Name?: string | undefined;
    readonly ParentName?: string | undefined;
  }[],
  names: ReadonlySet<string>,
): boolean {
  return labels.some((label) => names.has(label.Name ?? "") || names.has(label.ParentName ?? ""));
}

/** The moderation findings the factory reads from DetectModerationLabels. */
export function moderationFindings(
  labels: readonly {
    readonly Name?: string | undefined;
    readonly ParentName?: string | undefined;
  }[],
) {
  return {
    sexualContent: moderated(labels, SEXUAL_LABELS),
    violence: moderated(labels, VIOLENCE_LABELS),
    hateSymbol: moderated(labels, HATE_SYMBOL_LABELS),
  };
}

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
    calls: 4,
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
          ...moderationFindings(moderation.ModerationLabels ?? []),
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
