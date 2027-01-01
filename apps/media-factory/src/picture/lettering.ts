// Shape in the factory. SVG viewers and the PNG rasterizer get the same outlines.
import { readFileSync } from "node:fs";
import bidi, { type Bidi } from "bidi-js";
import { create, type Font } from "fontkit";

const bundled = (name: string) =>
  create(readFileSync(new URL(`./fonts/${name}.ttf`, import.meta.url))) as Font;
const reading = bundled("Literata");
const fallback = [
  "NotoSansJP",
  "NotoSansArabic",
  "NotoSansSC",
  "NotoSansKR",
  "NotoSansHebrew",
  "NotoSansArmenian",
  "NotoSansGeorgian",
  "NotoSansThai",
  "NotoSansDevanagari",
  "NotoEmoji",
  "Unifont",
].map(bundled);
const clusters = new Intl.Segmenter("en", { granularity: "grapheme" });
// Node loads the CommonJS factory directly. NodeNext types its default as a namespace.
const order = (bidi as unknown as () => Bidi)();

function runs(words: string, preferred: Font) {
  const line = words.normalize("NFC");
  const embedding = order.getEmbeddingLevels(line);
  const visual = order.getReorderedIndices(line, embedding);
  const positions = new Uint32Array(line.length);
  visual.forEach((logical, rank) => {
    positions[logical] = rank;
  });
  const parts: { font: Font | undefined; text: string; level: number; position: number }[] = [];
  const faces = [preferred, reading, ...fallback];
  // Keep graphemes and joining sequences logical for fontkit. Only move whole runs.
  for (const { segment, index } of clusters.segment(line)) {
    const level = embedding.levels[index]!;
    const letters = Array.from(segment.replace(/[\uFE0E\uFE0F\p{Bidi_Control}]/gu, ""), (c) =>
      level % 2 ? (order.getMirroredCharacter(c) ?? c) : c,
    );
    if (!letters.length) continue;
    const font = faces.find((f) =>
      letters.every((c) => c === "\u200d" || f.hasGlyphForCodePoint(c.codePointAt(0)!)),
    );
    const text = letters.join("");
    const last = parts.at(-1);
    if (last && last.font === font && last.level === level) last.text += text;
    else parts.push({ font, text, level, position: positions[index]! });
  }
  return parts.sort((a, b) => a.position - b.position);
}

function escapeText(words: string) {
  return words.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function shape(words: string, size: number, font = reading) {
  let advance = 0;
  let left = 0;
  let right = 0;
  let above = 0;
  let below = 0;
  const shaped = runs(words, font).map(({ font, text, level }) => {
    const origin = advance;
    // Preserve the actual characters for SVG readers with additional script support.
    if (!font) {
      advance += size * Array.from(clusters.segment(text)).length;
      right = Math.max(right, advance);
      above = Math.max(above, size);
      below = Math.max(below, size / 4);
      return { text, origin };
    }
    const run = font.layout(text, [], null, null, level % 2 ? "rtl" : "ltr");
    const scale = size / font.unitsPerEm;
    const box = run.bbox;
    left = Math.min(left, origin + box.minX * scale);
    above = Math.max(above, box.maxY * scale);
    below = Math.max(below, -box.minY * scale);
    advance += run.advanceWidth * scale;
    right = Math.max(right, advance, origin + box.maxX * scale);
    return { run, scale, origin };
  });
  const width = right - left;
  function draw(x: number, y: number, anchor: string, ink: string) {
    const start = x - left - (anchor === "middle" ? width / 2 : 0);
    const title = escapeText(words);
    const paths = shaped.map(({ run, scale, origin, text }) => {
      if (!run)
        return `<text x="${start + origin}" y="${y}" font-size="${size}">${escapeText(text)}</text>`;
      let cursor = 0;
      const glyphs = run.glyphs.map((glyph, i) => {
        const pos = run.positions[i]!;
        const offset = cursor + pos.xOffset;
        cursor += pos.xAdvance;
        const path = glyph.path.toSVG();
        return path ? `<path transform="translate(${offset} ${pos.yOffset})" d="${path}"/>` : "";
      });
      return `<g transform="translate(${start + origin} ${y}) scale(${scale} ${-scale})">${glyphs.join("")}</g>`;
    });
    return `<g data-x="${x}" data-y="${y}" data-width="${width}" data-size="${size}" fill="${ink}"><title>${title}</title>${paths.join("")}<text x="${start}" y="${y}" font-size="${size}" opacity="0" style="user-select:text">${title}</text></g>`;
  }
  return { width, above, below, draw };
}

export function label(
  x: number,
  y: number,
  words: string,
  anchor = "middle",
  size = 14,
  ink = "#000000",
  font?: Font,
) {
  return shape(words, size, font).draw(x, y, anchor, ink);
}

/** Shape candidate lines as a whole so kerning, joining and overhangs count. */
export function wrap(words: string, width: number, size: number, font?: Font): string[] {
  const fits = (text: string) => shape(text, size, font).width <= width;
  const lines: string[] = [];
  let line = "";
  for (const word of words.split(/\s+/u)) {
    if (!word) continue;
    const joined = line ? `${line} ${word}` : word;
    if (fits(joined)) {
      line = joined;
      continue;
    }
    if (line) {
      lines.push(line);
      if (fits(word)) {
        line = word;
        continue;
      }
    }
    line = "";
    for (const { segment } of clusters.segment(word)) {
      if (line && !fits(line + segment)) {
        lines.push(line);
        line = "";
      }
      line += segment;
    }
  }
  if (line || !lines.length) lines.push(line);
  return lines;
}
