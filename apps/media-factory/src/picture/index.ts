// Pictures: one record per answer, drawn from the world's look file, with alt text from the record.
import { altText } from "./alt.js";
import { type DrawnFrame, draw, drawing } from "./draw.js";
import { type Look, LookError, readLook } from "./look.js";
import { buildView, decodeAnswer, decodeSeen, type View } from "./view.js";

export { altText } from "./alt.js";
export { AI_LABEL, PAINT_DEADLINE_MS } from "./check.js";
export { draw, plainMap } from "./draw.js";
export type { Look, LookSound } from "./look.js";
export { LookError, parseLook, readLook } from "./look.js";
export {
  type Asked,
  createPaintings,
  DARK_ALT,
  DARK_SVG,
  MAX_PANELS,
  type Paintings,
  type Shown,
} from "./painting.js";
export {
  CLIP_SECONDS,
  type Clip,
  type ClipLine,
  chooseSounds,
  createSounds,
  SoundError,
  type Sounds,
} from "./sounds.js";
export { buildView, decodeAnswer, type View } from "./view.js";
export { createWhyStrips, type WhyStrip, type WhyStrips } from "./why-strip.js";

export interface Picture extends DrawnFrame {
  readonly view: View;
}

export interface Pictures {
  /** Undefined when the look file is absent and every picture is the plain map. */
  readonly look: Look | undefined;
  /**
   * The picture for this visitor's answer, given their previous answer and `seen`, the ids of the
   * things and people all their earlier answers showed; without `seen` nothing is marked new. `invalid` when an answer is not one a guest
   * gets or `seen` is not a list of strings; `nothing` when the answer shows no place.
   */
  picture(answer: unknown, before?: unknown, seen?: unknown): Picture | "invalid" | "nothing";
}

export function createPictures(look: Look | undefined, captionChanges = false): Pictures {
  return {
    look,
    picture(answer, before, seen) {
      let view: View | undefined;
      try {
        view = buildView(
          decodeAnswer(answer),
          before === undefined ? undefined : decodeAnswer(before),
          decodeSeen(seen),
          look?.facts,
        );
      } catch {
        return "invalid";
      }
      if (view === undefined) return "nothing";
      return {
        view,
        ...drawing((used) => draw(view, look, captionChanges, used)),
        alt: altText(view),
      };
    },
  };
}

/** Reads the world's `picture/` directory, if the owner named one; a named one must hold a look file. */
export async function loadPictures(directory: string | undefined): Promise<Pictures> {
  if (directory === undefined) return createPictures(undefined);
  const look = await readLook(directory);
  if (look === undefined) throw new LookError("The look directory holds no look.json");
  return createPictures(look);
}
