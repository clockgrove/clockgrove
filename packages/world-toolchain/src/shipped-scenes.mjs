import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { factorySettings, painterOptions, pictureSettings } from "../../../infra/media-factory.ts";
import { PAINTING_RECIPE, painterIdentity, paintingKey } from "../../contracts/src/painting-key.ts";
import { defaultPainter, style } from "./media-style.mjs";

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const name = z.string().min(1);
const point = z.tuple([z.int(), z.int()]);
const sidecar = z.strictObject({
  // The painting key covers this scene as JSON: keep the field order of `paintingScene`.
  scene: z
    .strictObject({
      frame: point.optional(),
      backdropLettering: z.array(name).optional(),
      captionedLight: z.literal(true).optional(),
      place: name,
      placePiece: name.optional(),
      light: z.enum(["ambient", "illuminated"]),
      lightWords: name.optional(),
      states: z.array(name).optional(),
      ways: z.array(name),
      things: z.array(
        z.strictObject({
          name,
          lit: z.boolean().optional(),
          states: z.array(name).optional(),
          spot: point.optional(),
          holder: name.optional(),
          piece: name,
          count: z.number().int().positive().optional(),
        }),
      ),
      people: z.array(
        z.strictObject({
          name,
          kind: z.enum(["visitor", "inhabitant"]),
          spot: point.optional(),
          piece: name.optional(),
          states: z.array(name).optional(),
        }),
      ),
    })
    .transform(
      (scene) => /** @type {import("../../contracts/src/painting.ts").PaintingScene} */ (scene),
    ),
  recipe: z.number().int().positive(),
  pictureLookDigest: digest,
  painter: z.union([name, painterOptions.extend({ model: name }).transform(painterIdentity)]),
  reader: name,
  spentMicrousd: z.number().int().nonnegative(),
  sha256: digest,
  type: z.enum(["image/jpeg", "image/png", "image/webp"]),
  alt: name,
});
const extensions = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
/** @typedef {z.infer<typeof sidecar> & { lookupKey?: string }} Painting */
/** @param {Buffer} bytes */
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
/** @param {string} key @param {Painting} meta */
export const imageName = (key, meta) => key + "." + extensions[meta.type];

/** Verify every pair, including retired scenes, before spending or publishing.
 * @param {string} folder */
export async function readPaintings(folder) {
  /** @type {Map<string, Painting>} */
  const paintings = new Map();
  let files;
  try {
    files = await readdir(folder, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return paintings;
    throw error;
  }
  const names = new Set(files.filter((f) => f.isFile()).map((f) => f.name));
  for (const file of files) {
    if (!file.isFile() && /\.(json|jpg|png|webp)$/u.test(file.name))
      throw new Error("Expected a regular scene file " + file.name);
  }
  for (const file of [...names].sort()) {
    if (!file.endsWith(".json")) continue;
    const key = file.slice(0, -5);
    try {
      const meta = sidecar.parse(JSON.parse(await readFile(join(folder, file), "utf8")));
      if (
        (await paintingKey(meta.scene, meta.pictureLookDigest, meta.painter, meta.recipe)) !== key
      )
        throw new Error("scene key mismatch");
      const image = imageName(key, meta);
      if (!names.delete(image)) throw new Error("missing " + image);
      if (hash(await readFile(join(folder, image))) !== meta.sha256)
        throw new Error("image digest mismatch");
      paintings.set(key, meta);
    } catch (error) {
      throw new Error("Scene " + key + ": " + error.message);
    }
  }
  for (const file of names)
    if (/\.(jpg|png|webp)$/u.test(file)) throw new Error("Missing scene metadata for " + file);
  return paintings;
}

/** @param {Map<string, Painting>} paintings @param {ReadonlyMap<string,unknown>} scenes
 * @param {string} pictureLookDigest @param {import("../../contracts/src/painting.ts").PainterIdentity} painter */
export function reportPaintings(
  paintings,
  scenes,
  pictureLookDigest,
  painter,
  report = console.log,
) {
  for (const [key, meta] of paintings) {
    const label = meta.scene.place + " " + key;
    if (
      meta.recipe !== PAINTING_RECIPE ||
      meta.pictureLookDigest !== pictureLookDigest ||
      (!meta.lookupKey && JSON.stringify(meta.painter) !== JSON.stringify(painter))
    )
      report(label, "out of date");
    else if (!scenes.has(meta.lookupKey ?? key)) report(label, "no longer in the pack's list");
  }
}

/** @param {string} folder @param {string} key @param {Omit<Painting,"sha256">} metadata
 * @param {Buffer} bytes @param {Painting|undefined} previous */
export async function savePainting(folder, key, metadata, bytes, previous) {
  const meta = sidecar.parse({ ...metadata, sha256: hash(bytes) });
  const image = imageName(key, meta);
  const json = key + ".json";
  await mkdir(folder, { recursive: true });
  const staging = await mkdtemp(join(folder, ".painting-"));
  try {
    await writeFile(join(staging, image), bytes);
    await writeFile(join(staging, json), JSON.stringify(meta, null, 2) + "\n");
    await rename(join(staging, image), join(folder, image));
    await rename(join(staging, json), join(folder, json));
    if (previous && previous.type !== meta.type) await rm(join(folder, imageName(key, previous)));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/** Select the same picture inputs as media scenes, without enabling paid jobs from a style file.
 * @param {string} directory
 * @param {{look?: Record<string,unknown>,files?: Record<string,string>,paid?:{making:{sound:object,painter?:{model:string} & import("../../../infra/media-factory.ts").PainterOptions}}}} [media]
 */
export async function sceneInputs(directory, media, inventory = false) {
  const folder = join(directory, "picture/scenes");
  const paintings = await readPaintings(folder);
  if (!paintings.size && !inventory) return;
  const art = media ?? factorySettings.parse(await style(undefined, true, directory, ""));
  const picture = pictureSettings(art.look, art.files);
  const painter = painterIdentity(art.paid?.making.painter ?? { model: defaultPainter });
  if (art.paid && !art.paid.making.painter) {
    // The manifest has one lookup model. Keep the verified source keys for file reads and reports.
    const selected = new Set(paintings.keys());
    for (const meta of paintings.values()) {
      if (
        typeof meta.painter !== "string" ||
        meta.painter === painter ||
        meta.recipe !== PAINTING_RECIPE ||
        meta.pictureLookDigest !== picture.pictureLookDigest
      )
        continue;
      const key = await paintingKey(meta.scene, meta.pictureLookDigest, painter);
      if (selected.has(key)) continue;
      selected.add(key);
      meta.lookupKey = key;
    }
  }
  return { folder, paintings, picture, painter };
}

/** Snapshot the bytes to publish. Never upload a changed file under a previously checked digest.
 * @param {NonNullable<Awaited<ReturnType<typeof sceneInputs>>>} inputs
 * @param {ReadonlyMap<string,unknown>} [scenes]
 */
export async function sceneAssets({ folder, paintings, picture, painter }, scenes) {
  /** @type {Map<string,{key:string,bytes:Buffer,type:string}>} */
  const images = new Map();
  const entries = [];
  for (const [key, meta] of paintings) {
    const { recipe, pictureLookDigest, sha256, type, alt } = meta;
    if (
      recipe !== PAINTING_RECIPE ||
      pictureLookDigest !== picture.pictureLookDigest ||
      (!meta.lookupKey && JSON.stringify(meta.painter) !== JSON.stringify(painter)) ||
      (scenes && !scenes.has(meta.lookupKey ?? key))
    )
      continue;
    const bytes = await readFile(join(folder, imageName(key, meta)));
    if (hash(bytes) !== sha256) throw new Error("Scene " + key + ": image digest mismatch");
    images.set(sha256, { key: "scenes/" + sha256, bytes, type });
    entries.push([meta.lookupKey ?? key, { sha256, type, alt, spentMicrousd: meta.spentMicrousd }]);
  }
  if (!entries.length) return;
  const bytes = Buffer.from(JSON.stringify(Object.fromEntries(entries)));
  const digest = hash(bytes);
  return {
    settings: { ...picture, shipped: { digest, painter } },
    objects: [
      ...images.values(),
      { key: "scenes/" + digest + ".json", bytes, type: "application/json" },
    ],
  };
}
