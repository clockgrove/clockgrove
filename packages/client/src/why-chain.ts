import { decodeNotebookChange, record, string } from "@clockgrove/contracts/client";
import { choice, fieldsAt, list } from "./decode.js";
import { image } from "./media-pictures.js";

import type { PrivateGameWhyChain } from "./private-games.js";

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

/**
 * The chain in panels, captioned in its own words: one for each step, the latest six of a longer
 * chain. In a chain of one or two steps each change is told as its act and then its outcome, and a
 * single change alone begins with how the thing was. Fewer than three come back only when nothing
 * happened to the thing, which makes no strip.
 */
export function whyPanels({ steps }: Pick<PrivateGameWhyChain, "steps">): readonly WhyPanel[] {
  const short = steps.length < WHY_PANELS.least;
  const missed: WhyPanel = { caption: WHY_MISSED, missed: true, things: [], people: [] };
  const panels = steps.flatMap((step): WhyPanel[] => {
    if (step.kind === "missed") return short ? [missed, missed] : [missed];
    const alone = (caption: string): WhyPanel => ({
      caption,
      missed: false,
      things: [step.thing],
      people: [],
    });
    if (step.kind === "now") return [alone(step.text)];
    const { act, outcome, things, people } = step;
    if (!short) return [{ caption: `${act} ${outcome}`, missed: false, things, people }];
    return [
      ...(steps.length === 1 ? [alone(step.before)] : []),
      { caption: act, missed: false, things, people },
      alone(outcome),
    ];
  });
  return panels.slice(-WHY_PANELS.most);
}

const comic = fieldsAt("why");
export const decodeWhyCaptions = comic(
  { steps: list(decodeNotebookChange), captions: list(string) },
  { key: string, reason: string },
);

export function decodeWhyStrip(value: unknown) {
  return "reason" in record(value, "strip")
    ? comic({ reason: string })(value)
    : comic({ madeBy: choice("ai"), alt: string, image })(value);
}
