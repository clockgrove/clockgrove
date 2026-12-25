import { MAX_SHOWN_BYTES } from "@clockgrove/contracts";
import { fail } from "./errors.js";
import { decodeResource } from "./manifest/encoding.js";
import type { WorldPackPorts } from "./manifest/types.js";
import { compareText, isRecord } from "./validation/shape.js";
import { type FoundMedia, VISITOR_POLICY_TYPE, type VisitorPolicy } from "./visitor-policy.js";

/** The directory of a pack's own directory that `media.file` paths are in, as `resources/` is. */
export const PACK_MEDIA_DIRECTORY = "media";

/** One of a source's media files, as whoever read it from the pack gives it. */
export interface PackMedia {
  readonly bytes: Uint8Array;
  /**
   * The media type the bytes themselves show, `audio/mp4` for an MP4 with sound and no picture;
   * absent when it is none their reader knows.
   */
  readonly type?: string;
}

/**
 * What stands for a media file in a copy of the source that others may read, such as a pack
 * artifact: enough to rebuild the same pack, and never the file.
 */
export interface PackMediaRecord {
  readonly sha256: string;
  readonly type?: string;
}

/** The file a pack carries for the photograph, recording or film with this asset id. */
export interface PackMediaFile {
  readonly assetId: string;
  /** Inside the pack's `media/` directory. */
  readonly path: string;
  readonly mediaType: string;
  readonly sha256: string;
}

// The media types each kind takes.
const FORMATS: Readonly<
  Record<FoundMedia["kind"], { readonly types: readonly string[]; readonly expected: string }>
> = {
  photograph: {
    types: ["image/jpeg", "image/png", "image/webp"],
    expected: "JPEG, PNG or WebP",
  },
  recording: {
    types: ["audio/mp4", "audio/mpeg", "audio/wav"],
    expected: "M4A, MP3 or WAV",
  },
  film: { types: ["video/mp4"], expected: "MP4 with a picture" },
};

/**
 * The largest file of each kind. Decision: a photograph or recording is never larger than one
 * tool's answer carries, so each opens in every app that shows its kind; a film, which no tool's
 * answer carries, is at most the 25 MiB the media desk takes of a photo.
 */
const LARGEST: Readonly<Record<FoundMedia["kind"], number>> = {
  photograph: MAX_SHOWN_BYTES,
  recording: MAX_SHOWN_BYTES,
  film: 25 * 1024 * 1024,
};

/**
 * The files the visitor policy among `resources` names, for a reader of a pack's directory to add
 * to the source as `media`. It judges nothing: what it can't read, validation refuses.
 */
export function namedMediaFiles(resources: Readonly<Record<string, Uint8Array>>): string[] {
  const files = new Set<string>();
  for (const [path, bytes] of Object.entries(resources)) {
    let policy: unknown;
    try {
      policy = decodeResource(bytes, path);
    } catch {
      continue;
    }
    if (!isRecord(policy) || policy.type !== VISITOR_POLICY_TYPE) continue;
    for (const entity of Array.isArray(policy.entities) ? policy.entities : []) {
      const file = isRecord(entity) && isRecord(entity.media) ? entity.media.file : undefined;
      if (typeof file === "string") files.add(file);
    }
  }
  return [...files].sort(compareText);
}

/**
 * Refuses a file the policy at `loc` names that `media` lacks, or that is no file of its thing's
 * kind, naming the thing and the file; and one in `media` that no thing names. Returns the files
 * by asset id.
 */
export async function checkMediaFiles(
  policy: VisitorPolicy | undefined,
  loc: string,
  media: ReadonlyMap<string, PackMedia | PackMediaRecord>,
  ports: WorldPackPorts,
): Promise<PackMediaFile[]> {
  const files = new Map<string, PackMediaFile>();
  const named = new Set<string>();
  for (const [i, { id, media: medium }] of (policy?.entities ?? []).entries()) {
    if (medium?.file === undefined || medium.assetId === undefined) continue;
    const { kind, assetId, file } = medium;
    const at = `${loc}.entities[${i}].media.file`;
    const names = `"${id}" names ${PACK_MEDIA_DIRECTORY}/${file}`;
    const carried = media.get(file);
    if (carried === undefined)
      return fail("MISSING_MEDIA_FILE", at, `${names}, which the pack does not carry`);
    named.add(file);
    const { types, expected } = FORMATS[kind];
    const { type } = carried;
    if (type === undefined || !types.includes(type))
      return fail(
        "WRONG_MEDIA_KIND",
        at,
        `${names}, which is ${type ?? "of no known type"}: a ${kind} is ${expected}`,
      );
    // The build that wrote a record measured the file.
    if ("bytes" in carried && carried.bytes.byteLength > LARGEST[kind])
      fail(
        "LIMIT_EXCEEDED",
        at,
        `${names}, which has ${carried.bytes.byteLength} bytes: a ${kind} has at most ${LARGEST[kind]}`,
      );
    if (files.has(assetId)) continue;
    const sha256 = "bytes" in carried ? await ports.sha256(carried.bytes) : carried.sha256;
    files.set(assetId, { assetId, path: file, mediaType: type, sha256 });
  }
  for (const file of media.keys())
    if (!named.has(file))
      fail("UNREFERENCED_RESOURCE", `media[${JSON.stringify(file)}]`, "no thing names this file");
  return [...files.values()].sort((left, right) => compareText(left.assetId, right.assetId));
}
