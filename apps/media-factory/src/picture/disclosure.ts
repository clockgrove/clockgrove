import { XMLParser } from "fast-xml-parser";
import sharp from "sharp";
import { type Drawing, embedded } from "./draw.js";
import type { Piece } from "./look.js";

const extension = "http://iptc.org/std/Iptc4xmpExt/2008-02-29/";
const rdf = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const vocabulary = "http://cv.iptc.org/newscodes/digitalsourcetype/";
const composite = "compositeWithTrainedAlgorithmicMedia";
const packet = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="${rdf}">
<rdf:Description rdf:about="" xmlns:Iptc4xmpExt="${extension}">
<Iptc4xmpExt:DigitalSourceType>${vocabulary}${composite}</Iptc4xmpExt:DigitalSourceType>
</rdf:Description></rdf:RDF></x:xmpmeta>`;

function ai(value: string) {
  const uri = value.trim().replace(/^https:/, "http:");
  const code = uri.startsWith(vocabulary) ? uri.slice(vocabulary.length) : uri;
  return code === "trainedAlgorithmicMedia" || code === composite;
}

const xml = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  processEntities: false,
  parseTagValue: false,
});
interface XmlNode {
  [key: string]: XmlNode[] | Record<string, string> | string | undefined;
  ":@"?: Record<string, string>;
  "#text"?: string;
}

// XMP permits a property as an attribute, literal element or resource URI.
// Resolve prefixes where declared, including on the SVG around an XMP packet.
function marked(nodes: XmlNode[], namespaces: Record<string, string> = {}): boolean {
  return nodes.some((node) => {
    const attrs = node[":@"] ?? {};
    const scope = { ...namespaces };
    for (const [key, value] of Object.entries(attrs)) {
      if (key.startsWith("@_xmlns:")) scope[key.slice("@_xmlns:".length)] = value;
      if (key === "@_xmlns") scope[""] = value;
    }
    function matches(key: string, uri: string, local: string) {
      const split = key.indexOf(":");
      return key.slice(split + 1) === local && scope[split < 0 ? "" : key.slice(0, split)] === uri;
    }
    if (
      Object.entries(attrs).some(
        ([key, value]) => matches(key.slice(2), extension, "DigitalSourceType") && ai(value),
      )
    )
      return true;
    return Object.entries(node).some(([key, children]) => {
      if (!Array.isArray(children)) return false;
      if (matches(key, extension, "DigitalSourceType")) {
        if (children.some((child) => ai(child["#text"] ?? ""))) return true;
        if (
          Object.entries(attrs).some(
            ([key, value]) => matches(key.slice(2), rdf, "resource") && ai(value),
          )
        )
          return true;
      }
      return marked(children, scope);
    });
  });
}

async function hasMark(piece: Piece) {
  const source =
    piece.type === "image/png" ? (await sharp(piece.bytes).metadata()).xmp : piece.bytes;
  if (!source) return false;
  const text = Buffer.from(source.buffer, source.byteOffset, source.byteLength).toString("utf8");
  if (!text.includes("DigitalSourceType")) return false;
  try {
    return marked(xml.parse(text));
  } catch {
    // A malformed packet supplies no source type.
    return false;
  }
}

/** Share each metadata read only within this answer, keeping panel attribution separate. */
export function renderDrawing(format: "png" | "jpeg" | "webp") {
  const marks = new Map<Piece, Promise<boolean>>();
  function inspect(piece: Piece) {
    const known = marks.get(piece);
    if (known) return known;
    const result = hasMark(piece);
    marks.set(piece, result);
    return result;
  }
  return async (frame: Drawing) => {
    const flags = await Promise.all(Array.from(frame[embedded] ?? [], inspect));
    const image = sharp(Buffer.from(frame.svg)).toFormat(format);
    if (flags.some(Boolean))
      return {
        bytes: await image.withXmp(packet).toBuffer(),
        disclosure: { madeBy: "ai", digitalSourceType: composite },
      };
    return { bytes: await image.toBuffer(), disclosure: undefined };
  };
}
