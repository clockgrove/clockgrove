import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, normalize, relative, resolve, sep, win32 } from "node:path";
import { create, type Font } from "fontkit";

function outside(path: string) {
  return isAbsolute(path) || path === ".." || path.startsWith(".." + sep);
}

/** Keep local look assets under the picture directory even through symbolic links. */
export async function readPictureAsset(directory: string, path: string) {
  const root = await realpath(directory);
  const file = await realpath(resolve(root, path));
  if (outside(relative(root, file))) throw new Error("Asset outside the look directory");
  if (!(await stat(file)).isFile()) throw new Error("Expected a picture file");
  return readFile(file);
}

// Fontkit parses the table directory but can still shape early glyphs in a truncated file.
function complete(font: Font, size: number) {
  type Table = { offset: number; length: number };
  const { directory } = font as Font & {
    directory: { length: number; tables: Record<string, Table> };
  };
  if (font.type !== "TTF") return directory.length === size;
  return Object.values(directory.tables).every(({ offset, length }) => offset + length <= size);
}

/** Check the same single-face outline font for local packs and inline media jobs. */
export async function pictureFont(
  value: unknown,
  read: (path: string) => Promise<Uint8Array>,
): Promise<{ path: string; bytes: Uint8Array; font: Font } | undefined> {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    !value.trim() ||
    win32.isAbsolute(value) ||
    outside(normalize(value))
  )
    throw new Error(
      `look.json font ${JSON.stringify(value)}: expected a relative path inside the picture directory`,
    );
  const path = normalize(value);
  try {
    const bytes = await read(path);
    const font = create(bytes);
    // Fontkit decodes tables lazily. Exercise shaping, metrics and outlines before accepting the file.
    if (
      font &&
      !("fonts" in font) &&
      complete(font, bytes.length) &&
      font.unitsPerEm > 0 &&
      font.ascent > font.descent
    ) {
      const ink = font.characterSet.find((code) => font.glyphForCodePoint(code).path.commands.length);
      if (ink !== undefined && Number.isFinite(font.layout(String.fromCodePoint(ink)).advanceWidth))
        return { path, bytes, font };
    }
  } catch {
    // Keep filesystem paths and parser internals out of the author diagnostic.
  }
  throw new Error(`look.json font ${JSON.stringify(value)}: cannot read a single outline font`);
}
