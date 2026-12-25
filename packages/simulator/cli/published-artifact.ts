import { withholdMedia } from "@clockgrove/world-pack-sdk";
import { decodeCanonicalBytes } from "../src/canonical-decode.js";
import { encodePackArtifact, readPackArtifact } from "./artifact.js";

/** Every string in a JSON document, its keys included. */
function* strings(value: unknown): Generator<string> {
  if (typeof value === "string") yield value;
  else if (typeof value === "object" && value !== null)
    for (const [key, item] of Object.entries(value)) {
      yield key;
      yield* strings(item);
    }
}

/**
 * The artifact file a page publishes beside `sidecars`, its other pack files by name. For each
 * thing with a carried file it leaves out the file's name, its `assetId` and its words, and refuses
 * a pack that also tells one of them somewhere else. With no such thing the bytes are as they were.
 */
export function publishedArtifact(
  artifact: Uint8Array,
  sidecars: Readonly<Record<string, Uint8Array>>,
): Uint8Array {
  const decoded = decodeCanonicalBytes(artifact);
  if (!decoded.ok) throw new Error("Expected canonical built pack artifact bytes");
  const file = readPackArtifact(decoded.value);
  const { resources, withheld } = withholdMedia(file.resources);
  if (withheld.length === 0) return artifact;
  const documents: [string, Uint8Array][] = [
    ["manifest.json", file.manifest],
    ...Object.entries(resources),
    ...file.scenarios.map(({ name, bytes }): [string, Uint8Array] => [`scenario ${name}`, bytes]),
    ...file.goldens.map(({ name, bytes }): [string, Uint8Array] => [`golden ${name}`, bytes]),
    ...Object.entries(sidecars),
  ];
  for (const [name, bytes] of documents) {
    const said = [...strings(JSON.parse(new TextDecoder().decode(bytes)))];
    for (const { thing, assetId, file: media, words } of withheld) {
      // A look already gives the thing's own name and description.
      const looked = [thing.name, thing.description].some((text) => String(text).includes(words));
      const told = said.includes(assetId)
        ? "asset id"
        : said.some((text) => text.includes(media))
          ? "file name"
          : !looked && said.some((text) => text.includes(words))
            ? "words"
            : undefined;
      if (told)
        throw new Error(
          `"${thing.id}" has a file whose ${told} ${name} also tells: the page would give it to anyone. Change one of them.`,
        );
    }
  }
  return encodePackArtifact(file.artifact, { ...file, resources }).bytes;
}
