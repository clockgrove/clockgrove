// package-export: *

/** The senses a plain fact is learned by, in the order they are told. */
export const FACT_SENSES = ["sight", "touch", "smell", "hearing"] as const;
export type FactSense = (typeof FACT_SENSES)[number];
export type FactValue = number | string | readonly string[];

/** The facts of a thing that each sense reaches. */
export const THING_FACTS_SENSED = {
  sight: ["size", "material", "condition", "heldBy", "restsOn", "bears", "moves"],
  touch: ["mass", "size", "material", "condition"],
  smell: ["material", "condition"],
  hearing: [],
} as const satisfies Record<FactSense, readonly string[]>;

const MASS_BANDS = [
  [100, "featherlight", "It weighs almost nothing."],
  [1000, "light", "It is light in the hand."],
  [5000, "weighty", "It has some weight to it."],
  [25000, "heavy", "It is heavy."],
  [100000, "very-heavy", "It is very heavy, a strain to lift."],
  [Number.POSITIVE_INFINITY, "immovable", "It is far too heavy to lift."],
] as const;

const PLAIN: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  size: {
    palm: "It would fit in a palm.",
    hand: "It is about the size of a hand.",
    armful: "It would take an armful to carry.",
    "two-person": "It would take two people to carry.",
    fixed: "It is fixed in place.",
  },
  height: {
    short: "They are short.",
    ordinary: "They are of ordinary height.",
    tall: "They are tall.",
  },
  reach: {
    short: "Their reach is short.",
    ordinary: "Their reach is ordinary.",
    long: "They have a long reach.",
  },
  strength: {
    weak: "They look weak.",
    ordinary: "They look of ordinary strength.",
    strong: "They look strong.",
  },
  grip: {
    slick: "The ground here is slick underfoot.",
    loose: "The ground here shifts underfoot.",
    firm: "The ground here is firm underfoot.",
  },
  moves: {
    carried: "It is carried.",
    rolled: "It rolls on wheels.",
  },
  footing: {
    firm: "The ground here is firm underfoot.",
    soft: "The ground here is soft underfoot.",
    rough: "The ground here is rough underfoot.",
  },
  light: {
    dark: "It is dark here.",
    dim: "The light here is dim.",
    bright: "It is bright here.",
  },
  sky: {
    covered: "There is a roof overhead.",
    clear: "The sky is open overhead.",
    sun: "The sun shines here.",
    rain: "Rain falls here.",
  },
  water: {
    none: "There is no standing water here.",
    shallow: "Shallow water covers the ground here.",
    deep: "Deep water fills this place.",
  },
};

const PHRASED: Readonly<Record<string, (value: string) => string>> = {
  material: (v) => `It is made of ${v}.`,
  condition: (v) => `It is ${v}.`,
  heldBy: (v) => `It is held by ${v}.`,
  restsOn: (v) => `It rests on ${v}.`,
  weather: (v) => `Here it is ${v}.`,
  ground: (v) => `The ground here is ${v}.`,
  writing: (v) => `It reads: “${v}”`,
  passages: (v) => `The ways on are ${v}.`,
};

/** A fact's value and words as a person would put them; mass as it feels to a body of `strength`. */
export function factInWords(
  fact: string,
  value: FactValue,
  strength?: unknown,
): { value: FactValue; words: string } {
  if (fact === "bears" && typeof value === "number") {
    const [, word] = MASS_BANDS[MASS_BANDS.findIndex(([most]) => value <= most)]!;
    return { value: word, words: `It would hold something ${word.replace("-", " ")}.` };
  }
  if (fact === "mass" && typeof value === "number") {
    let band = MASS_BANDS.findIndex(([most]) => value <= most);
    if (strength === "strong") band = Math.max(0, band - 1);
    if (strength === "weak") band = Math.min(MASS_BANDS.length - 1, band + 1);
    const [, word, words] = MASS_BANDS[band]!;
    return { value: word, words };
  }
  if (fact === "hands" && typeof value === "number") {
    const words =
      value === 0
        ? "They have no hands."
        : value === 1
          ? "They have one hand."
          : value === 2
            ? "They have two hands."
            : `They have ${value} hands.`;
    return { value, words };
  }
  const text = Array.isArray(value) ? value.join(", ") : String(value);
  const words = PLAIN[fact]?.[text] ?? PHRASED[fact]?.(text) ?? `${text}.`;
  return { value, words };
}
