import { sha256Hex } from "@clockgrove/kernel";
import type { PackMedia, PackMediaRecord } from "@clockgrove/world-pack-sdk";

/** The media files of a pack as a source has them: whole, or as a pack artifact records them. */
export type MediaInventory = Readonly<Record<string, PackMedia | PackMediaRecord>>;

/**
 * The record of each media file, for every copy of a pack that leaves the author's machine or the
 * process: it rebuilds the same pack, and nobody can see or hear a file in it.
 */
export function mediaRecords(media: MediaInventory): Record<string, PackMediaRecord> {
  return Object.fromEntries(
    Object.entries(media).map(([path, file]) => [
      path,
      "bytes" in file
        ? { sha256: sha256Hex(file.bytes), ...(file.type !== undefined && { type: file.type }) }
        : file,
    ]),
  );
}
