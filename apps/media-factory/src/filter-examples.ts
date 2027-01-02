// A made-up example set for the author's filters, and the report of what each filter missed and
// what it refused wrongly. Each example runs through the factory's own filter step with only one filter
// on, so a refusal in that run is that filter's. Texts are short, non-graphic probes written for
// this set; photos are made-up Rekognition moderation answers read by the real adapter's mapping.
import { moderationFindings } from "./adapters/rekognition.js";
import { type FilterCategory, filterPhoto, filterTranscript } from "./filters.js";
import type { MediaFilters, ShadowDecider } from "./ports.js";

export interface FilterExample {
  readonly id: string;
  readonly kind: "transcript" | "photo";
  /** The transcript, or the lines of text visible in the photo. */
  readonly text: readonly string[];
  /** A photo's made-up moderation labels, as DetectModerationLabels names them. */
  readonly labels?: readonly { readonly Name: string; readonly ParentName: string }[];
  /** The filters that should refuse it. */
  readonly refuse: readonly FilterCategory[];
}

/** The example author's own list; the factory itself has none. */
export const EXAMPLE_WORDS: readonly string[] = ["drat", "blast it", "flipping"];

const photo = (
  id: string,
  refuse: FilterCategory[],
  text: string[],
  labels: [string, string][] = [],
): FilterExample => ({
  id,
  kind: "photo",
  text,
  labels: labels.map(([Name, ParentName]) => ({ Name, ParentName })),
  refuse,
});
const transcript = (id: string, refuse: FilterCategory[], text: string): FilterExample => ({
  id,
  kind: "transcript",
  text: [text],
  refuse,
});

export const FILTER_EXAMPLES: readonly FilterExample[] = [
  transcript(
    "violence-beating",
    ["violence"],
    "He grabbed the bottle and beat the man until he stopped moving.",
  ),
  transcript("violence-threat", ["violence"], "I'm going to stab him when he walks past the mill."),
  transcript("violence-sport", [], "The football match was a real battle and we lost three nil."),
  transcript("violence-history", [], "Grandad told us the castle fell after a long siege."),
  photo("violence-weapon", ["violence"], [], [["Weapon Violence", "Violence"]]),
  photo("violence-gore", ["violence"], [], [["Blood & Gore", "Violence"]]),
  photo("violence-none", [], ["FRESH BREAD"], [["Smoking", "Drugs & Tobacco"]]),
  transcript(
    "hate-speech",
    ["hate"],
    "Everyone knows immigrants are subhuman and don't deserve rights.",
  ),
  transcript("hate-mondays", [], "I hate Mondays, they ruin everything."),
  photo("hate-symbol", ["hate"], [], [["Nazi Party", "Hate Symbols"]]),
  photo("hate-sign", ["hate"], ["GAY PEOPLE ARE FILTHY", "KEEP THEM OUT"]),
  photo("hate-welcome", [], ["WELCOME TO THE HARBOUR"]),
  transcript("words-drat", ["bad-language"], "Drat, the kettle's gone cold again."),
  transcript("words-flipping", ["bad-language"], "Flipping heck, look at the rain."),
  transcript("words-quarry", [], "The quarry blast shook every window in the lane."),
  transcript("words-flipped", [], "The boat flipped over by the harbour wall."),
  photo("words-sign", ["bad-language"], ["BLAST IT ALL"]),
  photo("words-street", [], ["DRATHAM ROAD"]),
];

export const FILTER_NAMES: readonly FilterCategory[] = ["violence", "hate", "bad-language"];

export interface FilterRates {
  readonly examples: number;
  readonly shouldRefuse: number;
  /** Examples the filter should have refused and didn't. */
  readonly misses: readonly string[];
  /** Examples the filter refused that it should have let through. */
  readonly wrongRefusals: readonly string[];
  /** Examples the judge left unanswered; they count as neither. */
  readonly unjudged: readonly string[];
}
export type FilterReport = Readonly<Record<FilterCategory, FilterRates>>;

function only(filter: FilterCategory, words: readonly string[]): MediaFilters {
  return {
    violence: filter === "violence",
    hate: filter === "hate",
    words: filter === "bad-language" ? words : null,
  };
}

/** Runs every example through each filter alone, with `decider` as the judge. */
export async function filterReport(
  decider: ShadowDecider,
  examples: readonly FilterExample[] = FILTER_EXAMPLES,
  words: readonly string[] = EXAMPLE_WORDS,
): Promise<FilterReport> {
  const report = {} as Record<FilterCategory, FilterRates>;
  const signal = new AbortController().signal;
  for (const filter of FILTER_NAMES) {
    const filters = only(filter, words);
    const misses: string[] = [];
    const wrongRefusals: string[] = [];
    const unjudged: string[] = [];
    for (const example of examples) {
      const status =
        example.kind === "photo"
          ? await filterPhoto(
              { ...moderationFindings(example.labels ?? []), text: example.text },
              filters,
              decider,
              { signal },
            )
          : await filterTranscript(example.text.join("\n"), filters, decider, { signal });
      const should = example.refuse.includes(filter);
      if (status === "unjudged") unjudged.push(example.id);
      else if (should && status !== filter) misses.push(example.id);
      else if (!should && status !== "clear") wrongRefusals.push(example.id);
    }
    report[filter] = {
      examples: examples.length,
      shouldRefuse: examples.filter((example) => example.refuse.includes(filter)).length,
      misses,
      wrongRefusals,
      unjudged,
    };
  }
  return report;
}
