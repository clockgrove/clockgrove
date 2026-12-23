import type {
  FACT_HEATS,
  FACT_POURABLES,
  FACT_WETNESS,
  PlainFactRecord,
  PlainFactValue,
} from "@clockgrove/world-pack-sdk";

export type Wetness = (typeof FACT_WETNESS)[number];
export type Heat = (typeof FACT_HEATS)[number];
export type Pourable = (typeof FACT_POURABLES)[number];

/** How a material takes water and fire. */
type MaterialClass = "paper" | "cloth" | "wood" | "wax" | "leather" | "metal" | "stone";

/** Keywords of the `material` fact, by class; the first keyword in the phrase decides. */
const MATERIAL_WORDS: Readonly<Record<MaterialClass, readonly string[]>> = {
  paper: ["paper", "parchment", "straw", "hay", "reed", "reeds", "card", "cardboard", "tinder"],
  cloth: [
    "cloth",
    "linen",
    "wool",
    "woollen",
    "cotton",
    "canvas",
    "rope",
    "rag",
    "rags",
    "silk",
    "felt",
    "hemp",
    "sailcloth",
    "fabric",
  ],
  wood: [
    "wood",
    "wooden",
    "timber",
    "oak",
    "pine",
    "birch",
    "plank",
    "planks",
    "bark",
    "twig",
    "twigs",
    "stick",
    "sticks",
    "wicker",
    "bamboo",
    "driftwood",
    "firewood",
  ],
  wax: ["wax", "beeswax", "tallow", "paraffin"],
  leather: ["leather", "hide", "bone", "horn"],
  metal: [
    "metal",
    "iron",
    "steel",
    "copper",
    "brass",
    "bronze",
    "tin",
    "gold",
    "silver",
    "lead",
    "pewter",
  ],
  stone: [
    "stone",
    "rock",
    "brick",
    "clay",
    "ceramic",
    "pottery",
    "glass",
    "shell",
    "slate",
    "marble",
    "flint",
    "porcelain",
    "earthenware",
  ],
};

/** How each class takes water: soaks it up, takes it slowly, or sheds it. */
const SOAKING: Readonly<Record<MaterialClass, "absorbent" | "porous" | "shedding">> = {
  paper: "absorbent",
  cloth: "absorbent",
  wood: "porous",
  wax: "shedding",
  leather: "porous",
  metal: "shedding",
  stone: "shedding",
};

/** Turns a fuel burns before it is ash (decision: the order paper, cloth and wood burn through). */
const BURN_TURNS: Partial<Readonly<Record<MaterialClass, number>>> = {
  paper: 1,
  cloth: 2,
  wood: 3,
};

/** Ash keeps one part in a hundred of the fuel's mass (decision: the usual ash content of wood). */
const ASH_PARTS = 100;

const WET: readonly Wetness[] = ["dry", "damp", "soaked"];
const LIQUIDS: readonly Pourable[] = ["water", "oil"];

export function materialClass(material: string): MaterialClass | undefined {
  const words = material.toLowerCase().split(/[^a-z]+/u);
  for (const word of words)
    for (const [kind, list] of Object.entries(MATERIAL_WORDS))
      if (list.includes(word)) return kind as MaterialClass;
  return undefined;
}

export interface ThingElements {
  readonly wetness: Wetness;
  readonly heat: Heat;
  /** Turns it has burned, while it burns. */
  readonly burnt?: number;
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

/** One thing that appeared, moved or left, recorded on the turn that caused it. */
export type ElementChange =
  | { readonly kind: "caught"; readonly objectId: string }
  | { readonly kind: "put-out"; readonly objectId: string; readonly by: "water" | "rain" }
  | {
      readonly kind: "burned";
      readonly objectId: string;
      /** The ash left, and the rest that left as smoke and heat, when its mass is known. */
      readonly ashGrams?: number;
      readonly goneGrams?: number;
    }
  | {
      readonly kind: "poured";
      readonly from: string;
      readonly into: string;
      readonly substance: Pourable;
      readonly amount: number;
    }
  | {
      readonly kind: "spilled";
      readonly from: string;
      /** A thing's pack id, or "ground". */
      readonly onto: string;
      readonly spaceId: string;
      readonly substance: Pourable;
      readonly amount: number;
      /** A liquid soaks in; grain lies where it fell. */
      readonly soaked: boolean;
    };

/** What the pack says of its things and places, fixed for the game. */
export interface ElementRules {
  readonly fire: boolean;
  /** Tracked things in policy order. */
  readonly tracked: readonly string[];
  readonly materials: ReadonlyMap<string, MaterialClass>;
  readonly capacity: ReadonlyMap<string, number>;
  readonly mass: ReadonlyMap<string, number>;
  /** Things whose wetness or heat the author declared: told even at the start. */
  readonly declared: ReadonlySet<string>;
  readonly sky: ReadonlyMap<string, string>;
  readonly water: ReadonlyMap<string, string>;
  readonly start: Elements;
}

/** Where a thing is now: its place, its container and the person carrying it. */
export interface Where {
  readonly spaceId: string;
  readonly container?: string;
  readonly holder?: string;
}

function value(facts: readonly PlainFactRecord[], subject: string, fact: string) {
  return facts.find((record) => record.subject === subject && record.fact === fact)?.value;
}

/** The pack's element rules, or undefined when no thing has a material, a capacity or a state. */
export function elementRules(policy: {
  readonly entities: readonly { readonly id: string }[];
  readonly facts?: readonly PlainFactRecord[];
  readonly game?: { readonly fire?: true };
}): ElementRules | undefined {
  const facts = policy.facts ?? [];
  if (!facts.length) return;
  const fire = policy.game?.fire === true;
  const materials = new Map<string, MaterialClass>();
  const capacity = new Map<string, number>();
  const mass = new Map<string, number>();
  const declared = new Set<string>();
  const things: Record<string, ThingElements> = {};
  const tracked: string[] = [];
  for (const { id } of policy.entities) {
    const material = value(facts, id, "material");
    const kind = typeof material === "string" ? materialClass(material) : undefined;
    const holds = value(facts, id, "capacity");
    const wetness = value(facts, id, "wetness") as Wetness | undefined;
    let heat = value(facts, id, "heat") as Heat | undefined;
    if (!kind && holds === undefined && wetness === undefined && heat === undefined) continue;
    tracked.push(id);
    if (kind) materials.set(id, kind);
    if (typeof holds === "number") capacity.set(id, holds);
    const grams = value(facts, id, "mass");
    if (typeof grams === "number") mass.set(id, grams);
    if (wetness !== undefined || heat !== undefined) declared.add(id);
    if (heat === "burning" && !(fire && kind && BURN_TURNS[kind])) heat = "hot";
    const substance = value(facts, id, "holds") as Pourable | undefined;
    const amount = (value(facts, id, "amount") as number | undefined) ?? 0;
    things[id] = {
      wetness: wetness ?? "dry",
      heat: heat ?? "cold",
      ...(heat === "burning" && { burnt: 0 }),
      ...(substance && amount > 0 && { holds: substance, amount }),
    };
  }
  if (!tracked.length) return;
  const places = (fact: string) =>
    new Map(
      facts.flatMap((record) =>
        record.fact === fact && typeof record.value === "string"
          ? [[record.subject, record.value] as const]
          : [],
      ),
    );
  return {
    fire,
    tracked,
    materials,
    capacity,
    mass,
    declared,
    sky: places("sky"),
    water: places("water"),
    start: { things, spilled: [] },
  };
}

export type ElementAct =
  /** Hold a carried thing to another; `lit` when it is a burning light. */
  | {
      readonly kind: "hold";
      readonly objectId: string;
      readonly targetId: string;
      readonly lit: boolean;
    }
  /** Pour a carried holder into a holder, onto a thing, or onto the ground at `spaceId`. */
  | {
      readonly kind: "pour";
      readonly objectId: string;
      readonly into?: string;
      readonly spaceId: string;
    };

export type ElementRefusal = "no-effect" | "not-a-holder" | "empty" | "mixed" | "invalid-action";

type Draft = Record<string, ThingElements>;

function burning(thing: ThingElements | undefined) {
  return thing?.heat === "burning" && !thing.ash;
}

function wetter(
  rules: ElementRules,
  draft: Draft,
  id: string,
  how: "rain" | "splash" | "soak",
): boolean {
  const kind = rules.materials.get(id);
  const thing = draft[id];
  if (!kind || !thing || thing.ash) return false;
  const soaking = SOAKING[kind];
  const at = WET.indexOf(thing.wetness);
  const to =
    how === "splash" || soaking === "shedding"
      ? Math.max(at, 1)
      : how === "soak" || soaking === "absorbent"
        ? 2
        : Math.min(2, at + 1);
  draft[id] = { ...thing, wetness: WET[to]! };
  return how !== "splash";
}

function drier(rules: ElementRules, draft: Draft, id: string) {
  const kind = rules.materials.get(id);
  const thing = draft[id];
  if (!kind || !thing || thing.wetness === "dry") return;
  const at = WET.indexOf(thing.wetness);
  draft[id] = { ...thing, wetness: SOAKING[kind] === "shedding" ? "dry" : WET[at - 1]! };
}

function putOut(draft: Draft, id: string, by: "water" | "rain", changes: ElementChange[]) {
  const { burnt: _, ...rest } = draft[id]!;
  draft[id] = { ...rest, heat: "charred" };
  changes.push({ kind: "put-out", objectId: id, by });
}

/** Heat a thing as a flame held or pressed to it does; a dry fuel catches when fire is on. */
function scorch(rules: ElementRules, draft: Draft, id: string, changes: ElementChange[]) {
  const kind = rules.materials.get(id);
  const thing = draft[id];
  if (!kind || !thing || thing.ash || thing.heat === "burning") return;
  const dry = thing.wetness === "dry";
  drier(rules, draft, id);
  const now = draft[id]!;
  if (rules.fire && dry && BURN_TURNS[kind]) {
    draft[id] = { ...now, heat: "burning", burnt: 0 };
    changes.push({ kind: "caught", objectId: id });
  } else if (now.heat !== "charred") draft[id] = { ...now, heat: "hot" };
}

function spill(
  spilled: Elements["spilled"][number][],
  spaceId: string,
  substance: Pourable,
  amount: number,
) {
  const index = spilled.findIndex((s) => s.spaceId === spaceId && s.substance === substance);
  if (index < 0) spilled.push({ spaceId, substance, amount });
  else spilled[index] = { ...spilled[index]!, amount: spilled[index]!.amount + amount };
}

function touching(a: Where, b: Where, aId: string, bId: string) {
  if (a.spaceId !== b.spaceId) return false;
  if (a.holder !== undefined && a.holder === b.holder) return true;
  if (a.container === bId || b.container === aId) return true;
  return a.container !== undefined && a.container === b.container;
}

/**
 * One turn of the elements: the act first, then rain, standing water, sun and fire act on every
 * tracked thing where it now is. Refuses an act that cannot happen, changing nothing.
 */
export function stepElements(
  rules: ElementRules,
  before: Elements,
  where: ReadonlyMap<string, Where>,
  act?: ElementAct,
):
  | { readonly ok: true; readonly elements: Elements; readonly changes: readonly ElementChange[] }
  | { readonly ok: false; readonly code: ElementRefusal } {
  const draft: Draft = { ...before.things };
  const spilled = [...before.spilled];
  const changes: ElementChange[] = [];
  const heated = new Set<string>();
  if (act?.kind === "hold") {
    if (act.objectId === act.targetId) return { ok: false, code: "invalid-action" };
    const hot = act.lit || burning(draft[act.objectId]);
    if (!hot || !rules.materials.has(act.targetId) || draft[act.targetId]?.ash)
      return { ok: false, code: "no-effect" };
    scorch(rules, draft, act.targetId, changes);
    heated.add(act.targetId);
  } else if (act?.kind === "pour") {
    const from = draft[act.objectId];
    if (!rules.capacity.has(act.objectId) || !from) return { ok: false, code: "not-a-holder" };
    if (!from.holds || !from.amount) return { ok: false, code: "empty" };
    if (act.into === act.objectId) return { ok: false, code: "invalid-action" };
    const substance = from.holds;
    let left = from.amount;
    const { holds: _, amount: __, ...emptied } = from;
    draft[act.objectId] = emptied;
    const into = act.into === undefined ? undefined : draft[act.into];
    // A holder burned to ash holds nothing: what is poured on it spills.
    const room = act.into === undefined || into?.ash ? undefined : rules.capacity.get(act.into);
    if (act.into !== undefined && room !== undefined && into) {
      if (into.holds && into.holds !== substance) return { ok: false, code: "mixed" };
      const moved = Math.min(left, room - (into.amount ?? 0));
      if (moved > 0) {
        draft[act.into] = { ...into, holds: substance, amount: (into.amount ?? 0) + moved };
        changes.push({
          kind: "poured",
          from: act.objectId,
          into: act.into,
          substance,
          amount: moved,
        });
        left -= moved;
      }
    }
    if (left > 0) {
      const onto = act.into !== undefined && room === undefined ? act.into : "ground";
      const soaked = LIQUIDS.includes(substance);
      const spaceId = where.get(onto)?.spaceId ?? act.spaceId;
      changes.push({
        kind: "spilled",
        from: act.objectId,
        onto,
        spaceId,
        substance,
        amount: left,
        soaked,
      });
      spill(spilled, spaceId, substance, left);
      if (onto !== "ground" && substance === "water") {
        const was = burning(draft[onto]);
        if (wetter(rules, draft, onto, "soak") && was) putOut(draft, onto, "water", changes);
      }
    }
  }
  // Fires that burned before this turn and still do: one the act lit spreads from next turn on.
  const fires = rules.fire
    ? rules.tracked.filter(
        (id) => burning(before.things[id]) && burning(draft[id]) && where.has(id),
      )
    : [];
  for (const id of rules.tracked) {
    const at = where.get(id);
    const thing = draft[id];
    if (!at || !thing || thing.ash) continue;
    const exposed = at.container === undefined;
    const sky = exposed ? rules.sky.get(at.spaceId) : undefined;
    const water = rules.water.get(at.spaceId);
    const was = burning(thing);
    let soaked = false;
    if (sky === "rain") soaked = wetter(rules, draft, id, "rain") || soaked;
    if (water === "deep" || (water === "shallow" && at.holder === undefined && exposed))
      soaked = wetter(rules, draft, id, "soak") || soaked;
    else if (water === "shallow") wetter(rules, draft, id, "splash");
    if (was && soaked) {
      putOut(draft, id, sky === "rain" ? "rain" : "water", changes);
      continue;
    }
    if (sky === "sun") {
      drier(rules, draft, id);
      warm(draft, id);
    }
    const near = fires.filter((other) => other !== id && where.get(other)!.spaceId === at.spaceId);
    if (near.some((other) => touching(at, where.get(other)!, id, other))) {
      if (!was) scorch(rules, draft, id, changes);
      heated.add(id);
    } else if (near.length) {
      drier(rules, draft, id);
      warm(draft, id);
    }
    if (draft[id]!.heat === "hot" && !heated.has(id)) draft[id] = { ...draft[id]!, heat: "warm" };
  }
  for (const id of fires) {
    const thing = draft[id]!;
    if (!burning(thing)) continue;
    const burnt = (thing.burnt ?? 0) + 1;
    const turns = BURN_TURNS[rules.materials.get(id)!] ?? 1;
    if (burnt < turns) {
      draft[id] = { ...thing, burnt };
      continue;
    }
    const { burnt: _, holds, amount, ...rest } = thing;
    draft[id] = { ...rest, heat: "charred", ash: true };
    const grams = rules.mass.get(id);
    const ash = grams === undefined ? undefined : Math.max(1, Math.floor(grams / ASH_PARTS));
    changes.push({
      kind: "burned",
      objectId: id,
      ...(grams !== undefined && { ashGrams: ash!, goneGrams: grams - ash! }),
    });
    if (holds && amount) {
      const spaceId = where.get(id)!.spaceId;
      changes.push({
        kind: "spilled",
        from: id,
        onto: "ground",
        spaceId,
        substance: holds,
        amount,
        soaked: LIQUIDS.includes(holds),
      });
      spill(spilled, spaceId, holds, amount);
    }
  }
  return { ok: true, elements: { things: draft, spilled }, changes };
}

function warm(draft: Draft, id: string) {
  const thing = draft[id]!;
  const next = { frozen: "cold", cold: "warm" } as const;
  if (thing.heat === "frozen" || thing.heat === "cold")
    draft[id] = { ...thing, heat: next[thing.heat] };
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
      burning(elements.things[id]) && where.has(id) ? [where.get(id)!.spaceId] : [],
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
