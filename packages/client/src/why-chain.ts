import { decodeNotebookChange, record, string } from "@clockgrove/contracts/client";
import { choice, fieldsAt, list } from "./decode.js";
import { image } from "./media-pictures.js";

/** From issue 1801: a Why strip has three to six panels. */
export const WHY_PANELS = { least: 3, most: 6 } as const;
/** The caption of a step the player did not perceive. */
export const WHY_MISSED = "Something happened that you didn't see.";

/** One panel of a Why strip: its caption, and the names of what it shows. */
export interface WhyPanel {
  readonly caption: string;
  /** A mystery panel, which shows nothing of the step. */
  readonly missed: boolean;
  readonly things: readonly string[];
  /** Other visitors; the player is "You" in the caption. */
  readonly people: readonly string[];
}

const comic = fieldsAt("why");
export const decodeWhyCaptions = comic(
  { steps: list(decodeNotebookChange), captions: list(string) },
  { key: string, reason: string, reasonCode: string },
);

export function decodeWhyStrip(value: unknown) {
  return "reason" in record(value, "strip")
    ? comic({ reason: string }, { reasonCode: string })(value)
    : comic({ madeBy: choice("ai"), alt: string, image })(value);
}
