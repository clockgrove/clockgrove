import { buildView, decodeAnswer, decodeSeen, describeBand } from "@clockgrove/client";
import { pictureSelector, pictureStates } from "@clockgrove/contracts";
import { base64, embedded, svg } from "./draw.js";
import { label, wrap } from "./lettering.js";
import type { Look, Piece } from "./look.js";

/** One labelled token per carried thing, light reading and change summary. */
export function drawBand(answer: unknown, before: unknown, seen: unknown, look?: Look) {
  let view;
  let band: ReturnType<typeof describeBand>;
  try {
    const current = decodeAnswer(answer);
    view = buildView(
      current,
      before === undefined ? undefined : decodeAnswer(before),
      decodeSeen(seen),
      look?.facts,
    );
    if (!view) return "nothing";
    band = describeBand(view, current.lightLeft, current.changes);
  } catch {
    return "invalid";
  }
  const width = 640;
  const x = look ? 60 : 16;
  const used = new Set<Piece>();
  const body: string[] = [];
  let top = 8;
  const select = pictureSelector(new Set(look?.pieces.keys()));
  for (const { words, key } of band.rows) {
    const id = key.slice("thing:".length);
    const item =
      key.startsWith("thing:") && [...view.carried, ...view.things].find((e) => e.id === id);
    const piece = look?.pieces.get(
      item
        ? select(
            "thing",
            id,
            pictureStates(view.visibleFacts?.filter((s) => s.subject === id) ?? [], item.lit),
            look.families?.[id],
          )
        : key,
    );
    if (piece) {
      used.add(piece);
      body.push(
        `<image x="12" y="${top + 4}" width="36" height="36" href="data:${piece.type};base64,${base64(piece.bytes)}"/>`,
      );
    }
    const lines = wrap(words, width - x - 16, 18, look?.font);
    for (const [index, line] of lines.entries()) {
      body.push(label(x, top + 28 + 24 * index, line, "start", 18, undefined, look?.font));
    }
    top += 44 + 24 * (lines.length - 1);
  }
  return { [embedded]: used, svg: svg(width, top + 8, body), alt: band.alt };
}
