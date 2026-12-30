import type { Heat, Pourable, Wetness } from "@clockgrove/domain";
import type { ElementAct, ElementRefusal, ElementRules, Where } from "@clockgrove/kernel";
import type { PlainFactValue } from "@clockgrove/world-pack-sdk";

export type { ElementChange } from "@clockgrove/domain";
export {
  type BurnedThing,
  breakElements,
  type ElementAct,
  type ElementRefusal,
  type ElementWorld,
  stepElements,
  turnElementRules as elementRules,
  type Where,
} from "@clockgrove/kernel";

// Keep the turn game's stored fields explicit here. The private-game freeze checks each
// field independently of the living world's domain state.
export interface ThingElements {
  readonly wetness: Wetness;
  readonly heat: Heat;
  /** Turns it has burned, while it burns. */
  readonly burnt?: number;
  /** Who set it burning: a visitor's guest id; none for a fire the author set. */
  readonly by?: string;
  /** How hot it was before it caught, for putting it back. */
  readonly was?: Heat;
  /** It burned away; what is left is ash. */
  readonly ash?: true;
  /** A holder's contents, when it holds any. */
  readonly holds?: Pourable;
  readonly amount?: number;
}

export interface Elements {
  /** Each tracked thing by pack id. */
  readonly things: Readonly<Record<string, ThingElements>>;
  /** What was spilled and lies or soaked in, one entry per place and substance. */
  readonly spilled: readonly {
    readonly spaceId: string;
    readonly substance: Pourable;
    readonly amount: number;
  }[];
}

/** A pour or hold the elements turn down, in words naming the thing and what it was aimed at. */
export function elementRefusalReason(
  code: Exclude<ElementRefusal, "upholds">,
  kind: ElementAct["kind"],
  first: string,
  other: string | undefined,
) {
  const second = other ?? "the ground";
  const Upper = (text: string) => `${text[0]!.toUpperCase()}${text.slice(1)}`;
  const refused = code === "no-effect" && kind === "pour" ? "not-a-holder" : code;
  const reason = {
    "no-effect": `Holding ${first} to ${second} changes nothing.`,
    "not-a-holder": `${Upper(first)} holds nothing to pour.`,
    empty: `${Upper(first)} is empty.`,
    mixed: `${Upper(second)} holds something else; they would mix.`,
    "invalid-action": "A thing cannot be poured into or held to itself.",
    sealed: "What it holds stays as it is.",
  }[refused];
  return { code: refused, reason };
}

type Sense = "sight" | "touch" | "smell" | "hearing";

/** One state of a thing as the senses take it. */
export interface ToldElement {
  readonly fact: "wetness" | "heat" | "holds" | "amount";
  readonly value: PlainFactValue;
  readonly words: string;
  readonly senses: readonly Sense[];
}

/** What a thing's state tells: wetness and heat once declared or moved, a holder's contents. */
export function toldElements(rules: ElementRules, elements: Elements, id: string): ToldElement[] {
  const thing = elements.things[id];
  if (!thing) return [];
  const told: ToldElement[] = [];
  const start = rules.start.things[id]!;
  const moved =
    rules.declared.has(id) ||
    thing.wetness !== start.wetness ||
    thing.heat !== start.heat ||
    thing.ash === true;
  if (moved && rules.materials.has(id)) {
    const wet: Record<Wetness, readonly [string, readonly Sense[]]> = {
      dry: ["It feels dry.", ["touch"]],
      damp: ["It feels damp.", ["touch"]],
      soaked: ["It is soaked through.", ["sight", "touch"]],
    };
    const [wetWords, wetSenses] = wet[thing.wetness];
    told.push({ fact: "wetness", value: thing.wetness, words: wetWords, senses: wetSenses });
    const wax = rules.materials.get(id) === "wax";
    const heat: Record<Heat, readonly [string, readonly Sense[]]> = {
      frozen: ["It is frozen.", ["sight", "touch"]],
      cold: ["It feels cold.", ["touch"]],
      warm: ["It feels warm.", ["touch"]],
      hot: wax
        ? ["It is hot and has gone soft.", ["sight", "touch"]]
        : ["It is hot to the touch.", ["touch"]],
      burning: ["It is burning.", ["sight", "touch", "smell"]],
      charred: thing.ash
        ? ["It has burned to ash.", ["sight", "touch", "smell"]]
        : ["It is charred.", ["sight", "smell"]],
    };
    const [heatWords, heatSenses] = heat[thing.heat];
    told.push({ fact: "heat", value: thing.heat, words: heatWords, senses: heatSenses });
  }
  if (rules.capacity.has(id) && !thing.ash) {
    const amount = thing.amount ?? 0;
    told.push({
      fact: "holds",
      value: thing.holds ?? "nothing",
      words: thing.holds
        ? `It holds ${amount} ${amount === 1 ? "measure" : "measures"} of ${thing.holds}.`
        : "It is empty.",
      senses: ["sight", "touch"],
    });
    told.push({
      fact: "amount",
      value: amount,
      words: `It holds ${amount} of ${rules.capacity.get(id)} measures.`,
      senses: ["sight"],
    });
  }
  return told;
}

/** A fire cue a visitor takes in: seen, smelled or heard. */
export interface FireCue {
  readonly sense: "sight" | "smell" | "hearing";
  readonly text: string;
}

/**
 * The fire cues reaching someone at `spaceId` with `senses`: a fire there is seen, smelled and
 * heard; one a single exit away shows its glow and sends its smoke and crackle through that exit.
 */
export function fireCues(
  rules: ElementRules,
  elements: Elements,
  where: ReadonlyMap<string, Where>,
  spaces: readonly {
    readonly id: string;
    readonly exits: readonly { readonly name: string; readonly to: string }[];
  }[],
  spaceId: string,
  senses: readonly Sense[],
): FireCue[] {
  if (!rules.fire) return [];
  const burningPlaces = new Set(
    rules.tracked.flatMap((id) =>
      elements.things[id]?.heat === "burning" && !elements.things[id]?.ash && where.has(id)
        ? [where.get(id)!.spaceId]
        : [],
    ),
  );
  if (!burningPlaces.size) return [];
  const here = burningPlaces.has(spaceId);
  const exit = here
    ? undefined
    : spaces.find((space) => space.id === spaceId)?.exits.find(({ to }) => burningPlaces.has(to));
  if (!here && !exit) return [];
  const texts = here
    ? {
        sight: "A fire burns here.",
        smell: "You smell smoke.",
        hearing: "You hear a fire crackle.",
      }
    : {
        sight: `Firelight flickers through the way to the ${exit!.name}.`,
        smell: `Smoke drifts in from the ${exit!.name}.`,
        hearing: `You hear a fire crackle beyond the ${exit!.name}.`,
      };
  return (["sight", "smell", "hearing"] as const)
    .filter((sense) => senses.includes(sense))
    .map((sense) => ({ sense, text: texts[sense] }));
}
