import { type PaintingScene, paintingFit } from "@clockgrove/contracts";
import sharp from "sharp";
import type { MadeMedia } from "../ports.js";
import type { Look } from "./look.js";

// Leave room for a legible number and kind below each small token.
const SIZE = 96;
const ROW = SIZE + 32;
type Sample = { kind: paintingFit.PieceKind; pixels: Buffer };
export type Observed = paintingFit.PaintPiece & { readonly sample?: number };
export type Expected = Omit<paintingFit.Facts, "pieces"> & { readonly pieces: readonly Observed[] };

export async function thumbnail(bytes: Uint8Array) {
  return sharp(bytes)
    .resize(SIZE, SIZE, { fit: "contain", background: "transparent" })
    .toColourspace("srgb")
    .ensureAlpha()
    .raw()
    .toBuffer();
}

/** The numbers depend on rendered art, never on names, ids or the order in the scene. */
export async function samplesFor(scene: PaintingScene, facts: paintingFit.Facts, look?: Look) {
  const keys = look ? paintingFit.sampleKeys(scene, look) : [];
  const pixels = new Map<string, Buffer>();
  await Promise.all(
    [...new Set(keys)].map(async (key) => {
      const piece = key && look?.pieces.get(key);
      if (!piece) return;
      const rgba = await thumbnail(piece.bytes);
      // Fully transparent placeholders leave the actual artwork in the backdrop.
      for (let alpha = 3; alpha < rgba.length; alpha += 4) {
        if (rgba[alpha]) {
          pixels.set(key, rgba);
          break;
        }
      }
    }),
  );
  const samples: Sample[] = [];
  const pieces: Observed[] = [...facts.pieces];
  for (const kind of ["way", "thing", "person"] as const) {
    const entries = facts.pieces.flatMap((piece, i) => {
      const key = keys[i];
      return piece.kind === kind ? [{ piece, i, art: key ? pixels.get(key) : undefined }] : [];
    });
    const choices: Buffer[] = [];
    for (const { art } of entries)
      if (art && !choices.some((other) => other.equals(art))) choices.push(art);
    if (choices.length + Number(entries.some((entry) => !entry.art)) < 2) continue;
    choices.sort(Buffer.compare);
    for (const { piece, i, art } of entries)
      pieces[i] = {
        ...piece,
        sample: art ? samples.length + 1 + choices.findIndex((other) => other.equals(art)) : 0,
      };
    samples.push(...choices.map((pixels) => ({ kind, pixels })));
  }
  return { samples, expected: { ...facts, pieces } };
}

/** Only the reader gets the anonymous key. Preserve the original painting for delivery. */
export async function withSamples(
  picture: MadeMedia,
  samples: readonly Sample[],
): Promise<MadeMedia> {
  if (!samples.length) return picture;
  const image = sharp(picture.bytes);
  const { width, height } = await image.metadata();
  const columns = Math.max(1, Math.floor(width / SIZE));
  const bottom = ROW * Math.ceil(samples.length / columns);
  const overlays = samples.flatMap(({ kind, pixels }, i) => {
    const top = height + Math.floor(i / columns) * ROW;
    const left = (i % columns) * SIZE;
    const label = `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="32"><text x="48" y="22" text-anchor="middle" font-family="sans-serif" font-size="16">${kind} ${i + 1}</text></svg>`;
    return [
      { input: pixels, raw: { width: SIZE, height: SIZE, channels: 4 as const }, top, left },
      { input: Buffer.from(label), top: top + SIZE, left },
    ];
  });
  const bytes = await image
    .extend({ bottom, right: Math.max(0, SIZE - width), top: 0, left: 0, background: "#eee" })
    .composite(overlays)
    .png()
    .toBuffer();
  return { bytes, mediaType: "image/png" };
}
