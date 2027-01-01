// Shape in the factory. SVG viewers and the PNG rasterizer get the same outlines.
import { readFileSync } from "node:fs";
import { create, type Font } from "fontkit";

const bundled = (name: string) =>
  create(readFileSync(new URL(`./fonts/${name}.ttf`, import.meta.url))) as Font;
const reading = bundled("Literata");
const japanese = bundled("NotoSansJP");
const arabic = bundled("NotoSansArabic");
const clusters = new Intl.Segmenter("en", { granularity: "grapheme" });

function runs(words: string, preferred: Font) {
  const parts: { font: Font; text: string; rtl: boolean }[] = [];
  const faces = [preferred, reading, japanese, arabic];
  for (const { segment } of clusters.segment(words.normalize("NFC"))) {
    const letters = Array.from(segment.replace(/[\uFE0E\uFE0F]/gu, ""));
    const face = faces.find((f) => letters.every((c) => f.hasGlyphForCodePoint(c.codePointAt(0)!)));
    // Outside all shipped repertoires, identify the character instead of drawing .notdef.
    const text = face
      ? letters.join("")
      : letters.map((c) => `U+${c.codePointAt(0)!.toString(16).toUpperCase()}`).join("");
    const font = face ?? reading;
    const rtl = /\p{Script=Arabic}/u.test(text);
    const last = parts.at(-1);
    if (last && last.font === font && last.rtl === rtl) last.text += text;
    else parts.push({ font, text, rtl });
  }
  return parts;
}

export function shape(words: string, size: number, font = reading) {
  let advance = 0;
  let left = 0;
  let right = 0;
  let above = 0;
  let below = 0;
  const shaped = runs(words, font).map(({ font, text }) => {
    const run = font.layout(text);
    const scale = size / font.unitsPerEm;
    const origin = advance;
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
    const title = words.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    const paths = shaped.map(({ run, scale, origin }) => {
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
    return `<g data-x="${x}" data-y="${y}" data-width="${width}" data-size="${size}" fill="${ink}"><title>${title}</title>${paths.join("")}</g>`;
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
