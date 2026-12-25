import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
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
 * a pack that also tells one of them somewhere else, alone or inside another text. With no such thing the bytes are as they were.
 */
function publishedArtifact(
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
    const said = [name, ...strings(JSON.parse(new TextDecoder().decode(bytes)))];
    for (const { thing, assetId, file: media, words } of withheld) {
      // A look already gives the thing's own name and description.
      const looked = [thing.name, thing.description].some((text) => String(text).includes(words));
      const told = said.some((text) => text.includes(assetId))
        ? "asset id"
        : said.some((text) => text.includes(path.posix.basename(media)))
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

/** Where `file` is or would be, with every symbolic link followed. */
async function canonical(file: string): Promise<string> {
  try {
    return await realpath(file);
  } catch (error) {
    const parent = path.dirname(file);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === file) throw error;
    return path.join(await canonical(parent), path.basename(file));
  }
}

function contains(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * Writes the pack files a page publishes into `out/pack`, before the page's own `assets` in `out`.
 * An output that overlaps the source pack or artifact is refused with nothing written: it would
 * serve the media and the full policy beside the page, or write over the source.
 */
export async function publishPack(
  out: string,
  { pack, artifact }: { readonly pack: string; readonly artifact: string },
  assets: readonly string[],
): Promise<void> {
  const sidecars = ["map.json", "presentation.json"];
  const sources = await Promise.all([pack, artifact].map((file) => canonical(path.resolve(file))));
  const written = [...sidecars, "artifact.json"].map((name) => path.join("pack", name));
  for (const name of ["", "pack", ...written, ...assets]) {
    const resolved = await canonical(path.resolve(out, name));
    if (sources.some((source) => contains(source, resolved) || contains(resolved, source)))
      throw new Error("Web output must not overlap the source pack or artifact");
  }
  const files: Record<string, Uint8Array> = {};
  for (const name of sidecars) files[name] = await readFile(path.join(pack, name));
  files["artifact.json"] = publishedArtifact(await readFile(artifact), files);
  await mkdir(path.join(out, "pack"), { recursive: true });
  for (const [name, bytes] of Object.entries(files))
    await writeFile(path.join(out, "pack", name), bytes);
}
