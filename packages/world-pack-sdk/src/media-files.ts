import { MAX_SHOWN_BYTES } from "@clockgrove/contracts";
import type { FoundMedia } from "./declarations/media.js";
import { fail, WorldPackError } from "./errors.js";
import { decodeResource, encodeResource } from "./manifest/encoding.js";
import { compareText, isRecord, type Rec } from "./validation/shape.js";
import { VISITOR_POLICY_TYPE, type VisitorPolicy } from "./visitor-policy.js";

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

/** The file a pack carries for the photograph, recording or film with this asset id. */
export interface PackMediaFile {
  readonly assetId: string;
  /** Inside the pack's `media/` directory. */
  readonly path: string;
  readonly mediaType: string;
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

/** The visitor policy `bytes` hold and its entities; undefined for any other resource. */
function visitorEntities(bytes: Uint8Array, path: string) {
  let policy: unknown;
  try {
    policy = decodeResource(bytes, path);
  } catch {
    return undefined;
  }
  if (!isRecord(policy) || policy.type !== VISITOR_POLICY_TYPE) return undefined;
  const entities: unknown[] = Array.isArray(policy.entities) ? policy.entities : [];
  return { policy, entities };
}

const mediaOf = (entity: unknown): Rec | undefined =>
  isRecord(entity) && isRecord(entity.media) ? entity.media : undefined;

/**
 * The files the visitor policy among `resources` names, for a reader of a pack's directory to add
 * to the source as `media`. It judges nothing: what it can't read, validation refuses.
 */
export function namedMediaFiles(resources: Readonly<Record<string, Uint8Array>>): string[] {
  const files = new Set<string>();
  for (const [path, bytes] of Object.entries(resources))
    for (const entity of visitorEntities(bytes, path)?.entities ?? []) {
      const file = mediaOf(entity)?.file;
      if (typeof file === "string") files.add(file);
    }
  return [...files].sort(compareText);
}

/** A thing with a carried file, and what a published copy leaves out of it. */
export interface WithheldMedia {
  readonly thing: Rec;
  readonly assetId: string;
  readonly file: string;
  readonly words: string;
}

/**
 * A built pack's `resources` for a copy anyone can fetch: each thing with a carried file keeps what
 * a look and its rules give, and `withheld` in place of the file's name, its `assetId` and its
 * words. The copy builds only as `builtAs`, the pack it was made from.
 */
export function withholdMedia(resources: Readonly<Record<string, Uint8Array>>): {
  readonly resources: Readonly<Record<string, Uint8Array>>;
  readonly withheld: readonly WithheldMedia[];
} {
  const withheld: WithheldMedia[] = [];
  const published = { ...resources };
  for (const [path, bytes] of Object.entries(resources)) {
    const visitor = visitorEntities(bytes, path);
    if (!visitor?.entities.some((entity) => mediaOf(entity)?.file !== undefined)) continue;
    const entities = visitor.entities.map((entity) => {
      const media = mediaOf(entity);
      if (media?.file === undefined) return entity;
      const { file, assetId, transcript, description, ...rest } = media;
      withheld.push({
        thing: entity as Rec,
        assetId: String(assetId),
        file: String(file),
        words: String(transcript ?? description),
      });
      return { ...(entity as Rec), media: { ...rest, withheld: true } };
    });
    published[path] = encodeResource({ ...visitor.policy, entities });
  }
  return { resources: published, withheld };
}

/** Whether `bytes` are the visitor policy of a published copy, which leaves something out. */
export function withholds(bytes: Uint8Array, path: string): boolean {
  const entities = visitorEntities(bytes, path)?.entities ?? [];
  return entities.some((entity) => mediaOf(entity)?.withheld === true);
}

/**
 * Refuses a file the policy at `loc` names that `media` lacks, or that is no file of its thing's
 * kind, naming the thing and the file; and one in `media` that no thing names. Returns the files
 * by asset id. In a copy of the source without its files, the first refusal for one it lacks is
 * returned as `absent` instead: it stands unless the copy builds the pack it says it is of.
 */
export function checkMediaFiles(
  policy: VisitorPolicy | undefined,
  loc: string,
  media: ReadonlyMap<string, PackMedia>,
  copy: boolean,
): { readonly files: PackMediaFile[]; readonly absent?: WorldPackError } {
  let absent: WorldPackError | undefined;
  const files = new Map<string, PackMediaFile>();
  const named = new Set<string>();
  for (const [i, { id, media: medium }] of (policy?.entities ?? []).entries()) {
    if (medium?.file === undefined || medium.assetId === undefined) continue;
    const { kind, assetId, file } = medium;
    const at = `${loc}.entities[${i}].media.file`;
    const names = `"${id}" names ${PACK_MEDIA_DIRECTORY}/${file}`;
    const carried = media.get(file);
    if (carried === undefined) {
      const missing = `${names}, which the pack does not carry`;
      absent ??= new WorldPackError("MISSING_MEDIA_FILE", at, missing);
      if (copy) continue;
      throw absent;
    }
    named.add(file);
    const { types, expected } = FORMATS[kind];
    const { type } = carried;
    if (type === undefined || !types.includes(type))
      return fail(
        "WRONG_MEDIA_KIND",
        at,
        `${names}, which is ${type ?? "of no known type"}: a ${kind} is ${expected}`,
      );
    if (carried.bytes.byteLength > LARGEST[kind])
      fail(
        "LIMIT_EXCEEDED",
        at,
        `${names}, which has ${carried.bytes.byteLength} bytes: a ${kind} has at most ${LARGEST[kind]}`,
      );
    files.set(assetId, { assetId, path: file, mediaType: type });
  }
  for (const file of media.keys())
    if (!named.has(file))
      fail("UNREFERENCED_RESOURCE", `media[${JSON.stringify(file)}]`, "no thing names this file");
  return {
    files: [...files.values()].sort((left, right) => compareText(left.assetId, right.assetId)),
    ...(absent && { absent }),
  };
}
