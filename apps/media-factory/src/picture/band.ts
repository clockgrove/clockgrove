import { buildView, decodeAnswer, decodeSeen, describeBand } from "@clockgrove/client";
import { base64, label, svg, wrap } from "./draw.js";
import type { Look } from "./look.js";

/** One labelled token per carried thing, light reading and change summary. */
export function drawBand(answer: unknown, before: unknown, seen: unknown, look?: Look) {
  let band: ReturnType<typeof describeBand>;
  try {
    const current = decodeAnswer(answer);
    const view = buildView(
      current,
      before === undefined ? undefined : decodeAnswer(before),
      decodeSeen(seen),
    );
    if (!view) return "nothing";
    band = describeBand(view, current.lightLeft, current.changes);
  } catch {
    return "invalid";
  }
  const width = 640;
  const x = look ? 60 : 16;
  const body: string[] = [];
  let top = 8;
  for (const { words, key, fallback } of band.rows) {
    const piece = look?.pieces.get(key) ?? (fallback && look?.pieces.get(fallback));
    if (piece)
      body.push(
        `<image x="12" y="${top + 4}" width="36" height="36" href="data:${piece.type};base64,${base64(piece.bytes)}"/>`,
      );
    const lines = wrap(words, width - x - 16, 18);
    for (const [index, line] of lines.entries()) {
      body.push(label(x, top + 28 + 24 * index, line, "start", 18));
    }
    top += 44 + 24 * (lines.length - 1);
  }
  return { svg: svg(width, top + 8, body), alt: band.alt };
}
