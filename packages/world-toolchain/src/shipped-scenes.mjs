import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { PAINTING_RECIPE, paintingKey } from "../../contracts/src/painting.ts";

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const name = z.string().min(1);
const sidecar = z.strictObject({
  scene: z
    .strictObject({
      place: name,
      light: z.enum(["daylight", "lantern"]),
      ways: z.array(name),
      things: z.array(
        z.strictObject({
          name,
          lit: z.boolean().optional(),
          holder: name.optional(),
          piece: name,
          count: z.number().int().positive().optional(),
        }),
      ),
      people: z.array(z.strictObject({ name, kind: z.enum(["visitor", "inhabitant"]) })),
    })
    .transform(
      (scene) => /** @type {import("../../contracts/src/painting.ts").PaintingScene} */ (scene),
    ),
  recipe: z.number().int().positive(),
  pictureLookDigest: digest,
  painter: name,
  reader: name,
  spentMicrousd: z.number().int().nonnegative(),
  sha256: digest,
  type: z.enum(["image/jpeg", "image/png", "image/webp"]),
  alt: name,
});
const extensions = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
/** @typedef {z.infer<typeof sidecar>} Painting */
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
 * @param {string} pictureLookDigest @param {string} painter */
export function reportPaintings(paintings, scenes, pictureLookDigest, painter) {
  for (const [key, meta] of paintings) {
    const label = meta.scene.place + " " + key;
    if (
      meta.recipe !== PAINTING_RECIPE ||
      meta.pictureLookDigest !== pictureLookDigest ||
      meta.painter !== painter
    )
      console.log(label, "out of date");
    else if (!scenes.has(key)) console.log(label, "no longer in the pack's list");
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
