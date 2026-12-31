import {
  decodeResource,
  encodeResource,
  type WorldPackBuild,
  WorldPackError,
} from "@clockgrove/world-pack-sdk";

type Manifest = Record<string, unknown>;
const collections = new Set([
  "actors",
  "archetypes",
  "cognitiveSeeds",
  "migrations",
  "policies",
  "rules",
  "spaces",
  "traits",
]);
const ordered = new Set(["seedCommands", "materialClasses", "elementClasses", "facts"]);

const text = (value: unknown) => new TextDecoder().decode(encodeResource(value));
function key(value: unknown) {
  const entry = value as Manifest;
  return text([
    entry.id ?? entry.name ?? entry.type ?? entry.cue ?? entry.packId ?? "",
    entry.version ?? 0,
    entry,
  ]);
}

/** Preserve command execution order and the SDK's prescribed record orders. */
function sorted(manifest: Manifest) {
  const result = { ...manifest };
  for (const [name, list] of Object.entries(result)) {
    if (!Array.isArray(list) || ordered.has(name)) continue;
    const entries =
      name === "capabilities"
        ? list.map((entry) => ({
            ...entry,
            commands: [...entry.commands].sort((a, b) =>
              a.type < b.type ? -1 : a.type > b.type ? 1 : a.version - b.version,
            ),
          }))
        : list;
    result[name] = entries
      .map((value) => ({ value, key: key(value) }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      .map(({ value }) => value);
  }
  return result;
}

export function authorManifest(manifest: Manifest) {
  const result = sorted(manifest);
  delete result.expectedSeedProjectionHash;
  for (const field of collections) {
    const list = result[field];
    if (Array.isArray(list)) result[field] = list.map(({ sha256: _, ...entry }) => entry);
  }
  return new TextEncoder().encode(JSON.stringify(JSON.parse(text(result)), null, 2) + "\n");
}

export function builtManifest(build: WorldPackBuild) {
  return encodeResource(sorted((build.source as { manifest: Manifest }).manifest));
}

/** A sibling declaration names only its own resource. Never follow paths from a declaration. */
export function collectEntries(manifest: unknown, resources: Record<string, Uint8Array>) {
  for (const name of Object.keys(resources).sort()) {
    const suffix = ".entry.json";
    if (!name.endsWith(suffix)) continue;
    const declaration = decodeResource(resources[name]!, name) as Manifest;
    const field = declaration?.field;
    const list =
      typeof field === "string" && collections.has(field)
        ? (manifest as Manifest)?.[field]
        : undefined;
    if (
      !Array.isArray(list) ||
      typeof declaration.id !== "string" ||
      typeof declaration.version !== "number" ||
      Object.keys(declaration).some((k) => !["field", "id", "version"].includes(k))
    )
      throw new WorldPackError("MALFORMED_RESOURCE", name, "expected field, id and version");
    list.push({
      id: declaration.id,
      version: declaration.version,
      path: name.slice(0, -suffix.length),
    });
    delete resources[name];
  }
}
