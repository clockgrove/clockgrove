import { readdir, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  decodeResource,
  encodeResource,
  namedMediaFiles,
  PACK_MEDIA_DIRECTORY,
  type PackMedia,
  WorldPackError,
} from "@clockgrove/world-pack-sdk";
import { isFileSystemError, readBytes, UnreadableInput } from "./input.js";

import { collectEntries } from "./manifest.js";
export interface NamedBytes {
  readonly name: string;
  readonly bytes: Uint8Array;
}

/** A pack in the documented `worlds/<dir>` layout, read byte-exact. */
export interface PackFiles {
  /** Commitment to the private opening record, present on built artifacts only. */
  readonly openingRunHash?: string;
  readonly manifest: Uint8Array;
  readonly originalManifest?: Uint8Array;
  /** Resource bytes by manifest path. */
  readonly resources: Readonly<Record<string, Uint8Array>>;
  /** The `media/` files its things name and it has, by their path there; absent when none. */
  readonly media?: Readonly<Record<string, PackMedia>>;
  /** For a copy without `media`, such as an artifact: the content hash of the build that had it. */
  readonly builtAs?: string;
  /** `scenarios/<name>.json`, by name. */
  readonly scenarios: readonly NamedBytes[];
  /** `goldens/<name>.json`, by name. */
  readonly goldens: readonly NamedBytes[];
}

export interface SdkSource {
  readonly manifest: unknown;
  readonly resources: Readonly<Record<string, Uint8Array>>;
  readonly media?: PackFiles["media"];
  readonly builtAs?: string;
  readonly dependencyArtifacts: readonly [];
}

/** What of a pack its SDK source is made of. */
type SourceFiles = Pick<PackFiles, "manifest" | "resources" | "media" | "builtAs">;

/** Review copies written next to a golden; never goldens themselves. */
export const ACTUAL_SUFFIX = ".actual.json";

export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** The entries of a directory in code-unit order; none when it is absent. */
export async function directoryEntries(directory: string) {
  try {
    return (await readdir(directory, { withFileTypes: true })).sort((a, b) =>
      compareText(a.name, b.name),
    );
  } catch (error) {
    if (isFileSystemError(error) && error.code === "ENOENT") return [];
    if (isFileSystemError(error)) throw new UnreadableInput("INPUT_UNREADABLE");
    throw error;
  }
}

/** Every file under `base` by `/`-separated relative path, byte-exact. */
export async function walk(
  base: string,
  relative: string,
  out: Record<string, Uint8Array>,
): Promise<void> {
  for (const entry of await directoryEntries(join(base, relative))) {
    const next = relative === "" ? entry.name : `${relative}/${entry.name}`;
    if (entry.isDirectory()) await walk(base, next, out);
    else if (entry.isFile()) out[next] = await readBytes(join(base, next));
  }
}

async function jsonFiles(directory: string, ignoredSuffix: string | null): Promise<NamedBytes[]> {
  const files: NamedBytes[] = [];
  for (const entry of await directoryEntries(directory)) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    if (ignoredSuffix !== null && entry.name.endsWith(ignoredSuffix)) continue;
    files.push({
      name: entry.name.slice(0, -".json".length),
      bytes: await readBytes(join(directory, entry.name)),
    });
  }
  return files;
}

/**
 * The media type the bytes themselves show, by `file-type`. An MP4's own header names a film and a
 * recording alike, so for one its tracks decide, by `music-metadata`: a film has a picture.
 */
async function mediaType(bytes: Uint8Array): Promise<string | undefined> {
  // Both are loaded only for a pack that carries files.
  const { fileTypeFromBuffer } = await import("file-type");
  const type = (await fileTypeFromBuffer(bytes).catch(() => undefined))?.mime;
  if (type === undefined || !["video/mp4", "audio/mp4", "audio/x-m4a"].includes(type)) return type;
  const { parseBuffer } = await import("music-metadata");
  const read = await parseBuffer(bytes, { mimeType: "video/mp4" }).catch(() => undefined);
  if (read?.format.hasVideo) return "video/mp4";
  return read?.format.hasAudio ? "audio/mp4" : undefined;
}

/**
 * The files the pack's things name, from its `media/` directory. One that isn't there is left out,
 * for the build to refuse by name; so is one reached through a symbolic link, which could give a
 * deploy any file of its machine.
 */
export async function mediaFiles(
  directory: string,
  resources: PackFiles["resources"],
): Promise<Record<string, PackMedia>> {
  const files: Record<string, PackMedia> = {};
  for (const name of namedMediaFiles(resources)) {
    const file = join(directory, PACK_MEDIA_DIRECTORY, name);
    try {
      const own = join(await realpath(directory), PACK_MEDIA_DIRECTORY, name);
      if ((await realpath(file)) !== own || !(await stat(own)).isFile()) continue;
    } catch (error) {
      if (isFileSystemError(error)) continue;
      throw error;
    }
    const bytes = await readBytes(file);
    const type = await mediaType(bytes);
    files[name] = { bytes, ...(type && { type }) };
  }
  return files;
}

/** Reads `manifest.json`, `resources/**`, the `media/` files its things name, `scenarios/*.json` and `goldens/*.json`; nothing is written. */
export async function readPackDirectory(directory: string): Promise<PackFiles> {
  const manifest = await readBytes(join(directory, "manifest.json"));
  const resources: Record<string, Uint8Array> = {};
  await walk(join(directory, "resources"), "", resources);
  let expanded: Uint8Array | undefined;
  if (Object.keys(resources).some((path) => path.endsWith(".entry.json"))) {
    try {
      const document = decodeResource(manifest, "manifest.json");
      collectEntries(document, resources);
      expanded = encodeResource(document);
    } catch (error) {
      if (error instanceof WorldPackError) throw new UnreadableInput("NOT_PACK_SOURCE");
      throw error;
    }
  }
  const media = await mediaFiles(directory, resources);
  return {
    manifest: expanded ?? manifest,
    ...(expanded && { originalManifest: manifest }),
    resources,
    ...(Object.keys(media).length > 0 && { media }),
    scenarios: await jsonFiles(join(directory, "scenarios"), null),
    goldens: await jsonFiles(join(directory, "goldens"), ACTUAL_SUFFIX),
  };
}

/**
 * The SDK source of a pack. A manifest that is not SDK resource JSON throws the SDK's
 * `WorldPackError` (`MALFORMED_RESOURCE`); callers decide whether that is an unreadable input.
 */
export function sdkSource(files: SourceFiles): SdkSource {
  return {
    manifest: decodeResource(files.manifest, "manifest.json"),
    resources: files.resources,
    ...(files.media && { media: files.media }),
    ...(files.builtAs !== undefined && { builtAs: files.builtAs }),
    dependencyArtifacts: [],
  };
}

/** A manifest that is not SDK resource JSON is an unreadable pack source. */
export function readableSdkSource(files: SourceFiles): SdkSource {
  try {
    return sdkSource(files);
  } catch (error) {
    if (error instanceof WorldPackError) throw new UnreadableInput("NOT_PACK_SOURCE");
    throw error;
  }
}
