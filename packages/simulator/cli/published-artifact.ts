import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  BEHAVIOR_POLICY_TYPE,
  VISITOR_POLICY_TYPE,
  withholdMedia,
} from "@clockgrove/world-pack-sdk";
import { decodeCanonicalBytes } from "../src/canonical-decode.js";
import { encodePackArtifact, readPackArtifact } from "./artifact.js";

/** Every string in a JSON document, its keys included. */
function* strings(value: unknown, at: string): Generator<[string, string]> {
  if (typeof value === "string") yield [value, at];
  else if (typeof value === "object" && value !== null)
    for (const [key, item] of Object.entries(value)) {
      yield [key, at];
      yield* strings(item, Array.isArray(value) ? `${at}[${key}]` : `${at}.${key}`);
    }
}

/**
 * What a pack's documents keep from players, by document type: a word to say, help with a game, an
 * account's question, pieces and beliefs held in private, a thing to find, a line to earn, and the
 * words of media with no carried file. `withholdMedia` has already left out the others.
 */
const HIDDEN: Readonly<Record<string, readonly RegExp[]>> = {
  manifest: [/^facts\[\d+\]\.secret$/u],
  [VISITOR_POLICY_TYPE]: [
    /^(game\.)?fastenings\[\d+\]\.word$/u,
    /^(games\[\d+\]|game)\.(hints|walkthroughHints|question)$/u,
    /^games\[\d+\]\.starts\.(initial|late\.reserved)\[\d+\]\.(beliefs|holding)$/u,
    /^(game\.)?holdings\[\d+\]\.pieces$/u,
    /^entities\[\d+\]\.(discoverBy|group|manner\.knew|manner\.promise\.kept)$/u,
    /^entities\[\d+\]\.media\.(transcript|description)$/u,
    /^game\.characters\[\d+\]\.(persona|knew|knows)$/u,
  ],
  [BEHAVIOR_POLICY_TYPE]: [
    /^policy\.stances\.characters\[\d+\]\.subjects\[\d+\]\.line$/u,
    /^policy\.stances\.subjects\[\d+\]\.facts\[\d+\]\.claims\[\d+\]\.true$/u,
  ],
};

/** The path of every field of `value` that `hidden` names. */
function* hiddenFields(value: unknown, hidden: readonly RegExp[], at = ""): Generator<string> {
  if (hidden.some((one) => one.test(at))) yield at;
  else if (typeof value === "object" && value !== null)
    for (const [key, item] of Object.entries(value))
      yield* hiddenFields(
        item,
        hidden,
        Array.isArray(value) ? `${at}[${key}]` : at ? `${at}.${key}` : key,
      );
}

/** Refuses a pack with anything `HIDDEN`: everyone who opens the page could read it. */
function refuseHidden(manifest: Uint8Array, resources: Readonly<Record<string, Uint8Array>>) {
  const found: string[] = [];
  for (const [name, bytes] of [
    ["manifest.json", manifest] as const,
    ...Object.entries(resources),
  ]) {
    const document = JSON.parse(new TextDecoder().decode(bytes));
    const hidden = HIDDEN[bytes === manifest ? "manifest" : document?.type];
    if (hidden) for (const field of hiddenFields(document, hidden)) found.push(`${name}.${field}`);
  }
  if (found.length)
    throw new Error(
      `A published copy would give away what this pack hides:\n${found.join("\n")}\nHost the world instead of publishing it.`,
    );
}

/**
 * The artifact file a page publishes beside `sidecars`, its other pack files by name. For each
 * thing with a carried file it leaves out the file's name, its `assetId` and its words, and refuses
 * a pack that also tells one of them somewhere else, alone or inside another text, or that hides
 * anything else. With no such thing the bytes are as they were.
 */
function publishedArtifact(
  artifact: Uint8Array,
  sidecars: Readonly<Record<string, Uint8Array>>,
): Uint8Array {
  const decoded = decodeCanonicalBytes(artifact);
  if (!decoded.ok) throw new Error("Expected canonical built pack artifact bytes");
  const file = readPackArtifact(decoded.value);
  const { resources, withheld } = withholdMedia(file.resources);
  refuseHidden(file.manifest, resources);
  if (withheld.length === 0) return artifact;
  const documents: [string, Uint8Array][] = [
    ["manifest.json", file.manifest],
    ...Object.entries(resources),
    ...file.scenarios.map(({ name, bytes }): [string, Uint8Array] => [`scenario ${name}`, bytes]),
    ...file.goldens.map(({ name, bytes }): [string, Uint8Array] => [`golden ${name}`, bytes]),
    ...Object.entries(sidecars),
  ];
  for (const [name, bytes] of documents) {
    const said: [string, string][] = [
      [name, name],
      ...strings(JSON.parse(new TextDecoder().decode(bytes)), name),
    ];
    for (const { thing, assetId, file: media, words } of withheld) {
      for (const [label, secret] of [
        ["asset id", assetId],
        ["file name", path.posix.basename(media)],
        ["words", words],
      ] as const) {
        const match = said.find(([text]) => text.includes(secret));
        if (match)
          throw new Error(
            `"${thing.id}" repeats private media ${label} at ${match[1]}. Change the public text before publishing.`,
          );
      }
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
