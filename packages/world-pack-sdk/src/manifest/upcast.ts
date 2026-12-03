function isPlain(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    !(value instanceof Uint8Array)
  );
}

/**
 * Pure, synchronous schema-1 to schema-2 upcast: a schema-1 manifest gains
 * `schemaVersion: 2`, and each schema-1 asset entry is reduced to its `{ id }`,
 * since a schema-2 pack refers to assets by id only. The input is never mutated;
 * any other input, or an asset entry that is not an object with an `id`, is
 * returned unchanged so validation can refuse it with its own code.
 */
export function upcastWorldPackManifest(
  manifest: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  if (!isPlain(manifest) || manifest.schemaVersion !== 1) return manifest;
  const upcast: Record<string, unknown> = { ...manifest, schemaVersion: 2 };
  if (Array.isArray(manifest.assets)) {
    upcast.assets = manifest.assets.map((entry: unknown) =>
      isPlain(entry) && Object.hasOwn(entry, "id") ? { id: entry.id } : entry,
    );
  }
  return upcast;
}
