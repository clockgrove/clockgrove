# ADR: Media factory writes its pictures as SVG itself

**Status:** Accepted

**Date:** December 23, 2026

**Applies to:** implementation Waves 6–9 (media factory pictures, #1946)

---

## Context

After a move, the media factory draws a picture of what the visitor perceives from the world's
look file and its painted pieces. The same record must give the same picture, to the byte, and
a test must read every piece back out of the picture. The plain map, for a world without a
look file, needs text labels.

## Alternatives

- sharp's `composite` onto a canvas, written as PNG. The bytes come from libvips, libspng and
  zlib as built into sharp's prebuilt binary, so the same record could give other bytes on
  another platform or sharp release. Text labels need fonts through Pango, which reads the
  machine's own fonts.
- An SVG library (`svg.js`, `@svgdotjs/svg.js`) needs a DOM. A string builder
  (`fast-xml-builder`, already in the lockfile) writes XML, but the factory would still decide
  every element, attribute and number itself; it adds nothing to a fixed template.
- `resvg-js` renders SVG to PNG with bundled fonts, but ships a native binary per platform.

## Decision

Allow a narrow format exception in `apps/media-factory/src/picture/draw.ts` and its lettering helper. The factory writes an
SVG document from fixed templates: one `rect` background, lines and boxes for the plain map, and an `image` per piece with the piece file embedded as a base64 data URI
(`image/png` or `image/svg+xml`). For player lettering (#3595), fontkit shapes the pack or bundled
font and writes the glyph paths. Their fractional positions preserve kerning and advances.
bidi-js orders runs across the whole line. Each line keeps its XML-escaped words in a
group title and transparent selectable text. When no face covers a grapheme, the factory
measures and draws Unifont’s replacement glyph. No visible player text depends on host
fonts. Painter references keep the original
`text` elements and line breaks so their recipe stays stable. A client that needs a raster image renders the SVG
itself. For MCP turn images (#2437), the factory renders that same SVG on the world's behalf
with sharp. The byte stability guarantee applies to the source SVG.

## Consequences

The bytes depend only on the record and the look file's pieces and fonts. `apps/media-factory/test/pictures.journey.test.ts`
checks a committed SHA-256 of one picture and reads the picture back with `fast-xml-parser`
5.12.1, an independent parser. Revisit when a raster format is needed whose encoder is
byte-stable across platforms.
