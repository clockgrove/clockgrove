import type { SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import { type VisitorMap, type VisitorSenses, visitorDark } from "@clockgrove/kernel";
import type { PlainFactName, PlainFactRecord, PlainFactValue } from "@clockgrove/world-pack-sdk";
import type { GameAnswer } from "./private-game.js";

export type FactSense = "sight" | "touch" | "smell" | "hearing";

export interface KnownFact {
  /** The id as the answer shows it: a thing's handle, a person's id, or "here" for the place. */
  readonly subject: string;
  readonly fact: PlainFactName;
  readonly senses: readonly (FactSense | "trying")[];
  readonly value: PlainFactValue;
  readonly words: string;
}

type FactPolicy = VisitorMap & { readonly facts?: readonly PlainFactRecord[] };

const SENSES: readonly FactSense[] = ["sight", "touch", "smell", "hearing"];
const THING: readonly PlainFactName[] = [
  "mass",
  "size",
  "material",
  "condition",
  "heldBy",
  "restsOn",
  "bears",
  "moves",
];
const BODY: readonly PlainFactName[] = ["hands", "reach", "strength", "senses"];
const PLACE: readonly PlainFactName[] = [
  "light",
  "weather",
  "ground",
  "grip",
  "passages",
  "footing",
  "sky",
  "water",
];
const TRIED: readonly PlainFactName[] = ["mass", "size", "material", "condition"];

const REACHES: Record<"thing" | "body" | "place", Record<FactSense, readonly PlainFactName[]>> = {
  thing: {
    sight: ["size", "material", "condition", "heldBy", "restsOn", "bears", "moves"],
    touch: ["mass", "size", "material", "condition"],
    smell: ["material", "condition"],
    hearing: [],
  },
  body: { sight: ["hands", "reach", "strength"], touch: [], smell: [], hearing: [] },
  place: {
    sight: ["light", "weather", "ground", "grip", "passages", "footing", "sky", "water"],
    touch: ["ground", "grip", "footing", "water"],
    smell: ["weather"],
    hearing: ["weather", "passages", "sky"],
  },
};

const MASS_BANDS = [
  [100, "featherlight", "It weighs almost nothing."],
  [1000, "light", "It is light in the hand."],
  [5000, "weighty", "It has some weight to it."],
  [25000, "heavy", "It is heavy."],
  [100000, "very-heavy", "It is very heavy, a strain to lift."],
  [Number.POSITIVE_INFINITY, "immovable", "It is far too heavy to lift."],
] as const;

const PLAIN: Partial<Record<PlainFactName, Readonly<Record<string, string>>>> = {
  size: {
    palm: "It would fit in a palm.",
    hand: "It is about the size of a hand.",
    armful: "It would take an armful to carry.",
    "two-person": "It would take two people to carry.",
    fixed: "It is fixed in place.",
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

const PHRASED: Partial<Record<PlainFactName, (value: string) => string>> = {
  material: (v) => `It is made of ${v}.`,
  condition: (v) => `It is ${v}.`,
  heldBy: (v) => `It is held by ${v}.`,
  restsOn: (v) => `It rests on ${v}.`,
  weather: (v) => `Here it is ${v}.`,
  ground: (v) => `The ground here is ${v}.`,
  passages: (v) => `The ways on are ${v}.`,
};

function bodyValue(policy: FactPolicy, fact: PlainFactName) {
  return policy.facts?.find(
    (record) => record.subject === "visitor" && record.fact === fact && record.value !== undefined,
  )?.value;
}

/** A fact's value and words as a person would put them; mass only as it feels. */
function told(
  policy: FactPolicy,
  fact: PlainFactName,
  value: PlainFactValue,
): { value: PlainFactValue; words: string } {
  if (fact === "bears" && typeof value === "number") {
    const [, word] = MASS_BANDS[MASS_BANDS.findIndex(([most]) => value <= most)]!;
    return { value: word, words: `It would hold something ${word.replace("-", " ")}.` };
  }
  if (fact === "mass" && typeof value === "number") {
    let band = MASS_BANDS.findIndex(([most]) => value <= most);
    const strength = bodyValue(policy, "strength");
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

function tell(
  policy: FactPolicy,
  subject: string,
  shown: string,
  kind: "thing" | "body" | "place",
  reached: readonly FactSense[],
): KnownFact[] {
  const senses = ownSenses(policy, reached);
  const vocabulary = kind === "thing" ? THING : kind === "body" ? BODY : PLACE;
  const known: KnownFact[] = [];
  for (const fact of vocabulary) {
    const record = policy.facts?.find(
      (record) => record.subject === subject && record.fact === fact,
    );
    if (!record || record.value === undefined || record.secret) continue;
    const by = SENSES.filter(
      (sense) => senses.includes(sense) && REACHES[kind][sense].includes(fact),
    );
    if (!by.length) continue;
    known.push({ subject: shown, fact, senses: by, ...told(policy, fact, record.value) });
  }
  return known;
}

export interface FactViewer {
  readonly personaId: WorldPersonaId;
  readonly senses: VisitorSenses;
  readonly spaceId: SpaceId;
  readonly state: WorldState;
}

/** A thing the scene shows: its pack entity id and the one handle the visitor holds for it. */
export interface ShownThing {
  readonly entity: string;
  readonly shown: string;
}

/** The senses every visitor's body has: all four unless the pack says otherwise. */
export function bodySenses(policy: FactPolicy): readonly FactSense[] {
  return ownSenses(policy, SENSES);
}

/** The senses the visitor's body has of `reached`: all of them unless the pack says otherwise. */
function ownSenses(policy: FactPolicy, reached: readonly FactSense[]) {
  const own = bodyValue(policy, "senses");
  return Array.isArray(own) ? reached.filter((sense) => own.includes(sense)) : reached;
}

/**
 * The facts the visitor's senses reach from their place, about the place, each thing the scene
 * shows them (under the handle the scene issues it) and each visitor they see.
 */
export function answerFacts(
  policy: FactPolicy,
  viewer: FactViewer,
  things: readonly ShownThing[],
  people: GameAnswer["people"],
  states?: StatesOf,
): KnownFact[] {
  if (!policy.facts?.length) return [];
  const lit = !visitorDark(policy, viewer.spaceId, viewer.state, viewer.senses);
  return sensedFacts(policy, viewer.spaceId, lit, things, people, states);
}

/** What a thing's state tells now, by the senses each reaches: wetness, heat and contents. */
type StatesOf = (entity: string) => readonly {
  readonly fact: PlainFactName;
  readonly value: PlainFactValue;
  readonly words: string;
  readonly senses: readonly FactSense[];
}[];

/** `answerFacts` for a game that decides itself whether the visitor sees (`lit`) at `spaceId`. */
export function sensedFacts(
  policy: FactPolicy,
  spaceId: string,
  lit: boolean,
  things: readonly ShownThing[],
  people: GameAnswer["people"],
  states: StatesOf = () => [],
): KnownFact[] {
  const sight: readonly FactSense[] = lit ? ["sight"] : [];
  const known = tell(policy, spaceId, "here", "place", [...sight, "touch", "smell", "hearing"]);
  for (const { entity, shown } of things) {
    const reached = ownSenses(policy, [...sight, "touch", "smell"]);
    known.push(...tell(policy, entity, shown, "thing", [...sight, "touch", "smell"]));
    for (const state of states(entity)) {
      const by = state.senses.filter((sense) => reached.includes(sense));
      if (by.length)
        known.push({
          subject: shown,
          fact: state.fact,
          senses: by,
          value: state.value,
          words: state.words,
        });
    }
  }
  if (lit)
    for (const person of people)
      if (person.kind === "visitor")
        known.push(...tell(policy, "visitor", person.id, "body", ["sight"]));
  return known;
}

/**
 * What lifting the thing `entity`, shown as `shown`, reveals to a body that can feel it: its
 * secret heft, size, make and condition. Nothing to a body without touch.
 */
export function triedFacts(policy: FactPolicy, entity: string, shown: string): KnownFact[] {
  if (!policy.facts?.length || !ownSenses(policy, ["touch"]).length) return [];
  return TRIED.flatMap((fact) => {
    const record = policy.facts!.find(
      (record) => record.subject === entity && record.fact === fact,
    );
    if (!record?.secret || record.value === undefined) return [];
    return [{ subject: shown, fact, senses: ["trying"], ...told(policy, fact, record.value) }];
  });
}

const EXAMINE = { look: "sight", touch: "touch", smell: "smell", listen: "hearing" } as const;
const NOTHING = {
  sight: "You see nothing more.",
  touch: "You feel nothing more.",
  smell: "You smell nothing.",
  hearing: "You hear nothing.",
} as const;

/**
 * One sense's facts about `subject` (a shown thing, a person, or the place when undefined) in
 * plain words; looking at a thing or the place starts with its description.
 */
export function examineText(
  answer: {
    readonly look:
      | { readonly ok: false }
      | {
          readonly ok: true;
          readonly description: string;
          readonly entities: readonly { readonly id: string; readonly description: string }[];
        };
    readonly facts?: readonly KnownFact[];
    readonly inventory: readonly { readonly id: string; readonly description: string }[];
    readonly people: readonly { readonly id: string }[];
  },
  subject: string | undefined,
  sense: "look" | "touch" | "smell" | "listen" = "look",
  /** The scene's things under its handles, those found in the dark too. */
  things: readonly { readonly id: string; readonly description: string }[] = [],
): string | undefined {
  const target = subject ?? "here";
  const thing =
    target === "here"
      ? undefined
      : [...things, ...(answer.look.ok ? answer.look.entities : []), ...answer.inventory].find(
          ({ id }) => id === target,
        );
  const person = answer.people.find(({ id }) => id === target);
  if (target !== "here" && !thing && !person) return;
  const by = EXAMINE[sense];
  const words = (answer.facts ?? [])
    .filter((fact) => fact.subject === target && fact.senses.includes(by))
    .map((fact) => fact.words);
  if (sense === "look") {
    const description = thing
      ? thing.description
      : target === "here" && answer.look.ok
        ? answer.look.description
        : undefined;
    if (description !== undefined) return [description, ...words].join(" ");
  }
  return words.length ? words.join(" ") : NOTHING[by];
}
