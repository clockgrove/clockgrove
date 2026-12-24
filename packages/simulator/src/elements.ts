import type {
  ElementClass,
  ElementClassRecord,
  FACT_HEATS,
  FACT_POURABLES,
  FACT_WETNESS,
  PlainFactRecord,
  PlainFactValue,
} from "@clockgrove/world-pack-sdk";

export type Wetness = (typeof FACT_WETNESS)[number];
export type Heat = (typeof FACT_HEATS)[number];
export type Pourable = (typeof FACT_POURABLES)[number];

/** How each class takes water: soaks it up, takes it slowly, or sheds it. */
const SOAKING: Readonly<Record<ElementClass, "absorbent" | "porous" | "shedding">> = {
  tinder: "absorbent",
  cloth: "absorbent",
  wood: "porous",
  wax: "shedding",
  leather: "porous",
  hard: "shedding",
};

/** Turns a fuel burns before it is ash (decision: the order paper, cloth and wood burn through). */
const BURN_TURNS: Partial<Readonly<Record<ElementClass, number>>> = {
  tinder: 1,
  cloth: 2,
  wood: 3,
};

/** Ash keeps one part in a hundred of the fuel's mass (decision: the usual ash content of wood). */
const ASH_PARTS = 100;

const WET: readonly Wetness[] = ["dry", "damp", "soaked"];
const LIQUIDS: readonly Pourable[] = ["water", "oil"];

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
  readonly materials: ReadonlyMap<string, ElementClass>;
  readonly capacity: ReadonlyMap<string, number>;
  /** Things whose wetness or heat the author declared: told even at the start. */
  readonly declared: ReadonlySet<string>;
  /** Things whose `wetness` or `heat`, or what they hold, the author sealed: these never change. */
  readonly sealed: Readonly<Record<"wetness" | "heat" | "contents", ReadonlySet<string>>>;
  /** Things the game's rules protect, or whose `condition` or `mass` is sealed: never catch fire. */
  readonly unburnable: ReadonlySet<string>;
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

/**
 * The pack's element rules, or undefined when no thing has a sorted material, a capacity or a
 * state. A material no class sorts is left alone; `bodies`, the game's characters, are no things.
 * What the game's own rules protect (`fireproof`) never burns, not even from the start.
 */
export function elementRules(
  policy: {
    readonly entities: readonly { readonly id: string }[];
    readonly facts?: readonly PlainFactRecord[];
    readonly elementClasses?: readonly ElementClassRecord[];
    readonly game?: { readonly fire?: true };
  },
  bodies: ReadonlySet<string> = new Set(),
  fireproof: Iterable<string> = [],
): ElementRules | undefined {
  const facts = policy.facts ?? [];
  if (!facts.length) return;
  const fire = policy.game?.fire === true;
  const classes = new Map(
    (policy.elementClasses ?? []).map((entry) => [entry.material, entry.class] as const),
  );
  const sealing = (...names: string[]) =>
    new Set(
      facts.flatMap(({ subject, fact, status }) =>
        status === "sealed" && names.includes(fact) ? [subject] : [],
      ),
    );
  const shielded = new Set(fireproof);
  const unburnable = sealing("condition", "mass");
  const sealedHeat = sealing("heat");
  /** Whether a thing may start burning: a sealed `burning` outlasts a seal on what would burn. */
  const kindles = (id: string, kind: ElementClass | undefined) =>
    fire &&
    kind !== undefined &&
    BURN_TURNS[kind] !== undefined &&
    !shielded.has(id) &&
    (!unburnable.has(id) || sealedHeat.has(id));
  const materials = new Map<string, ElementClass>();
  const capacity = new Map<string, number>();
  const declared = new Set<string>();
  const things: Record<string, ThingElements> = {};
  const tracked: string[] = [];
  for (const { id } of policy.entities) {
    if (bodies.has(id)) continue;
    const material = value(facts, id, "material");
    const kind = typeof material === "string" ? classes.get(material) : undefined;
    const holds = value(facts, id, "capacity");
    const wetness = value(facts, id, "wetness") as Wetness | undefined;
    let heat = value(facts, id, "heat") as Heat | undefined;
    if (!kind && holds === undefined && wetness === undefined && heat === undefined) continue;
    tracked.push(id);
    if (kind) materials.set(id, kind);
    if (typeof holds === "number") capacity.set(id, holds);
    if (wetness !== undefined || heat !== undefined) declared.add(id);
    if (heat === "burning" && !kindles(id, kind)) heat = "hot";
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
    declared,
    sealed: {
      wetness: sealing("wetness"),
      heat: sealedHeat,
      contents: sealing("holds", "amount"),
    },
    unburnable: new Set([...unburnable, ...shielded]),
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

export type ElementRefusal =
  | "no-effect"
  | "not-a-holder"
  | "empty"
  | "mixed"
  | "invalid-action"
  | "sealed"
  | "upholds";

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

/** The world a turn's act left, as the elements find it. */
export interface ElementWorld {
  /** Where each thing is now, and where it was before the act. */
  readonly where: ReadonlyMap<string, Where>;
  readonly was: ReadonlyMap<string, Where>;
  /** The visitor whose turn it is. */
  readonly actor: string;
  /** Each broken thing still in its place: it holds nothing. */
  readonly broken: ReadonlySet<string>;
  /** Each piece this act made, with the thing it came from. */
  readonly pieces: ReadonlyMap<string, string>;
  /** The thing this act put back as it was before it broke or burned. */
  readonly restored?: string;
  /** A thing's grams now, when known. */
  readonly mass: (id: string) => number | undefined;
  /** The visitor who holds a thing or last carried it. */
  readonly placedBy: (id: string) => string | undefined;
  /** Whether another visitor claimed the thing and has not let `by` damage it. */
  readonly spared: (id: string, by: string) => boolean;
  /**
   * Whether burning the part `id` away, with the things `alight` gone too, would bring down a part
   * another visitor claimed and has not let `by` damage.
   */
  readonly upholds: (id: string, by: string, alight: readonly string[]) => boolean;
}

/** One thing a turn burned to ash, and who set the fire. */
export interface BurnedThing {
  readonly objectId: string;
  readonly by?: string;
  readonly ashGrams?: number;
}

type Draft = Record<string, ThingElements>;

function burning(thing: ThingElements | undefined) {
  return thing?.heat === "burning" && !thing.ash;
}

/** Set a thing's wetness or heat, unless the author sealed it. */
function set(
  rules: ElementRules,
  draft: Draft,
  id: string,
  state: { readonly wetness: Wetness } | { readonly heat: Heat },
) {
  if (!rules.sealed["wetness" in state ? "wetness" : "heat"].has(id))
    draft[id] = { ...draft[id]!, ...state };
}

/** A thing's state with its fire out and forgotten. */
function unlit({ burnt: _, by: __, was: ___, ...rest }: ThingElements): ThingElements {
  return rest;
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
  set(rules, draft, id, { wetness: WET[to]! });
  return how !== "splash";
}

function drier(rules: ElementRules, draft: Draft, id: string) {
  const kind = rules.materials.get(id);
  const thing = draft[id];
  if (!kind || !thing || thing.wetness === "dry") return;
  const at = WET.indexOf(thing.wetness);
  set(rules, draft, id, { wetness: SOAKING[kind] === "shedding" ? "dry" : WET[at - 1]! });
}

function putOut(
  rules: ElementRules,
  draft: Draft,
  id: string,
  by: "water" | "rain",
  changes: ElementChange[],
) {
  // A fire the author sealed never goes out.
  if (rules.sealed.heat.has(id)) return;
  draft[id] = { ...unlit(draft[id]!), heat: "charred" };
  changes.push({ kind: "put-out", objectId: id, by });
}

/** Heat a thing as a flame held or pressed to it does; a dry fuel catches when fire is on. */
function scorch(
  rules: ElementRules,
  draft: Draft,
  id: string,
  by: string | undefined,
  changes: ElementChange[],
) {
  const kind = rules.materials.get(id);
  const thing = draft[id];
  if (!kind || !thing || thing.ash || thing.heat === "burning") return;
  const dry = thing.wetness === "dry";
  drier(rules, draft, id);
  if (rules.sealed.heat.has(id)) return;
  const now = draft[id]!;
  if (rules.fire && dry && BURN_TURNS[kind] && !rules.unburnable.has(id)) {
    draft[id] = { ...now, heat: "burning", burnt: 0, was: thing.heat, ...(by && { by }) };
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

/** Empty a holder onto the ground at `spaceId`, on record. */
function empty(
  draft: Draft,
  spilled: Elements["spilled"][number][],
  changes: ElementChange[],
  id: string,
  spaceId: string,
) {
  const { holds, amount, ...rest } = draft[id]!;
  draft[id] = rest;
  if (!holds || !amount) return;
  const soaked = LIQUIDS.includes(holds);
  changes.push({
    kind: "spilled",
    from: id,
    onto: "ground",
    spaceId,
    substance: holds,
    amount,
    soaked,
  });
  spill(spilled, spaceId, holds, amount);
}

/** What broke spills what it held and passes its state to its pieces. */
function breakApart(
  rules: ElementRules,
  draft: Draft,
  spilled: Elements["spilled"][number][],
  changes: ElementChange[],
  { where, was, broken, pieces }: ElementWorld,
) {
  // A holder that broke or was used up spills where it was.
  for (const id of rules.tracked) {
    const at = where.get(id);
    const place = at ?? was.get(id);
    if (draft[id]!.holds && place && (!at || broken.has(id)))
      empty(draft, spilled, changes, id, place.spaceId);
  }
  // Pieces start as wet, as hot and as far burned as the thing was.
  for (const [piece, whole] of pieces) {
    const { holds: _, amount: __, ...state } = draft[whole] ?? {};
    if (draft[piece]) draft[piece] = { ...rules.start.things[piece]!, ...state };
  }
}

/** The elements after things broke once the turn's own step was taken, as in a fire's collapse. */
export function breakElements(rules: ElementRules, before: Elements, world: ElementWorld) {
  const draft: Draft = { ...before.things };
  const spilled = [...before.spilled];
  const changes: ElementChange[] = [];
  breakApart(rules, draft, spilled, changes, world);
  return { elements: { things: draft, spilled }, changes };
}

function touching(a: Where, b: Where, aId: string, bId: string) {
  if (a.spaceId !== b.spaceId) return false;
  if (a.holder !== undefined && a.holder === b.holder) return true;
  if (a.container === bId || b.container === aId) return true;
  return a.container !== undefined && a.container === b.container;
}

/**
 * One turn of the elements: what the act broke spills and passes its state to its pieces, then the
 * act's own pour or hold, then rain, standing water, sun and fire act on every tracked thing where
 * it now is. A thing another visitor claimed is left alone by what a visitor without their yes set
 * going: a fire they lit or carried, or the weather and water they carried the thing into.
 * Refuses an act that cannot happen, changing nothing.
 */
export function stepElements(
  rules: ElementRules,
  before: Elements,
  world: ElementWorld,
  act?: ElementAct,
):
  | {
      readonly ok: true;
      readonly elements: Elements;
      readonly changes: readonly ElementChange[];
      readonly burned: readonly BurnedThing[];
    }
  | { readonly ok: false; readonly code: ElementRefusal } {
  const { where } = world;
  const draft: Draft = { ...before.things };
  const spilled = [...before.spilled];
  const changes: ElementChange[] = [];
  const burned: BurnedThing[] = [];
  const heated = new Set<string>();
  const alightBut = (id: string) =>
    rules.tracked.filter((other) => other !== id && burning(draft[other]));
  /** Whether burning `id` away would bring down what another claimed and has not let one of `parties` damage. */
  const upheld = (id: string, ...parties: (string | undefined)[]) =>
    parties.some((by) => by !== undefined && world.upholds(id, by, alightBut(id)));
  breakApart(rules, draft, spilled, changes, world);
  if (world.restored !== undefined && draft[world.restored]) {
    const thing = draft[world.restored]!;
    const { ash, ...rest } = unlit(thing);
    draft[world.restored] =
      ash || thing.heat === "burning" ? { ...rest, heat: thing.was ?? "cold" } : thing;
  }
  if (act?.kind === "hold") {
    if (act.objectId === act.targetId) return { ok: false, code: "invalid-action" };
    const hot = act.lit || burning(draft[act.objectId]);
    if (!hot || !rules.materials.has(act.targetId) || draft[act.targetId]?.ash)
      return { ok: false, code: "no-effect" };
    const lit = burning(draft[act.targetId]);
    scorch(rules, draft, act.targetId, world.actor, changes);
    if (!lit && burning(draft[act.targetId]) && upheld(act.targetId, world.actor))
      return { ok: false, code: "upholds" };
    heated.add(act.targetId);
  } else if (act?.kind === "pour") {
    const from = draft[act.objectId];
    if (!rules.capacity.has(act.objectId) || !from || from.ash)
      return { ok: false, code: "not-a-holder" };
    if (!from.holds || !from.amount) return { ok: false, code: "empty" };
    if (act.into === act.objectId) return { ok: false, code: "invalid-action" };
    const substance = from.holds;
    let left = from.amount;
    const { holds: _, amount: __, ...emptied } = from;
    draft[act.objectId] = emptied;
    const into = act.into === undefined ? undefined : draft[act.into];
    // A holder broken or burned to ash holds nothing: what is poured on it spills.
    const room =
      act.into === undefined || into?.ash || world.broken.has(act.into)
        ? undefined
        : rules.capacity.get(act.into);
    if (
      rules.sealed.contents.has(act.objectId) ||
      (room !== undefined && rules.sealed.contents.has(act.into!))
    )
      return { ok: false, code: "sealed" };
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
      // Where the thing was when poured on: a character may carry it off in the same turn.
      const spaceId = world.was.get(onto)?.spaceId ?? act.spaceId;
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
        if (wetter(rules, draft, onto, "soak") && was) putOut(rules, draft, onto, "water", changes);
      }
    }
  }
  // Fires that burned before this turn and still do: one the act lit spreads from next turn on.
  const alight = (id: string) => burning(before.things[world.pieces.get(id) ?? id]);
  const fires = rules.fire
    ? rules.tracked.filter((id) => where.has(id) && alight(id) && burning(draft[id]))
    : [];
  const spared = (id: string, ...parties: (string | undefined)[]) =>
    parties.some((by) => by !== undefined && world.spared(id, by));
  /** Who set a fire going: whoever lit it, or else carried it where it is. */
  const setter = (fire: string) => draft[fire]!.by ?? world.placedBy(fire);
  for (const id of rules.tracked) {
    const at = where.get(id);
    const thing = draft[id];
    if (!at || !thing || thing.ash) continue;
    const placer = world.placedBy(id);
    const kept = spared(id, placer);
    const exposed = at.container === undefined;
    const sky = exposed ? rules.sky.get(at.spaceId) : undefined;
    const water = rules.water.get(at.spaceId);
    const was = burning(thing);
    // Water always puts a fire out; otherwise it leaves a spared thing as it is.
    if (!kept || was) {
      let soaked = false;
      if (sky === "rain") soaked = wetter(rules, draft, id, "rain") || soaked;
      if (water === "deep" || (water === "shallow" && at.holder === undefined && exposed))
        soaked = wetter(rules, draft, id, "soak") || soaked;
      else if (water === "shallow") wetter(rules, draft, id, "splash");
      if (was && soaked) {
        putOut(rules, draft, id, sky === "rain" ? "rain" : "water", changes);
        continue;
      }
    }
    if (sky === "sun" && !kept) {
      drier(rules, draft, id);
      warm(rules, draft, id);
    }
    const near = fires.filter(
      (other) =>
        other !== id &&
        where.get(other)!.spaceId === at.spaceId &&
        !spared(id, placer, draft[other]!.by, world.placedBy(other)),
    );
    const touched = near.find((other) => touching(at, where.get(other)!, id, other));
    if (touched !== undefined) {
      if (!was && !upheld(id, placer, draft[touched]!.by, world.placedBy(touched)))
        scorch(rules, draft, id, setter(touched), changes);
      heated.add(id);
    } else if (near.length) {
      drier(rules, draft, id);
      warm(rules, draft, id);
    }
    if (draft[id]!.heat === "hot" && !heated.has(id)) set(rules, draft, id, { heat: "warm" });
  }
  for (const id of fires) {
    const thing = draft[id]!;
    if (!burning(thing) || rules.sealed.heat.has(id) || rules.unburnable.has(id)) continue;
    const burnt = (thing.burnt ?? 0) + 1;
    const turns = BURN_TURNS[rules.materials.get(id)!] ?? 1;
    if (burnt < turns) {
      draft[id] = { ...thing, burnt };
      continue;
    }
    const { burnt: _, by, ...rest } = thing;
    draft[id] = { ...rest, heat: "charred", ash: true };
    const grams = world.mass(id);
    const ash = grams === undefined ? undefined : Math.max(1, Math.floor(grams / ASH_PARTS));
    burned.push({ objectId: id, ...(by && { by }), ...(ash !== undefined && { ashGrams: ash }) });
    changes.push({
      kind: "burned",
      objectId: id,
      ...(grams !== undefined && { ashGrams: ash!, goneGrams: grams - ash! }),
    });
    empty(draft, spilled, changes, id, where.get(id)!.spaceId);
  }
  return { ok: true, elements: { things: draft, spilled }, changes, burned };
}

function warm(rules: ElementRules, draft: Draft, id: string) {
  const { heat } = draft[id]!;
  if (heat === "frozen" || heat === "cold")
    set(rules, draft, id, { heat: heat === "frozen" ? "cold" : "warm" });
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
