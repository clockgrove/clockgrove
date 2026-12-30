// package-export: *

import {
  type AmountsPolicy,
  type ElementChange,
  type ElementClass,
  type Elements,
  type Heat,
  hasMaterial,
  type MaterialExposure,
  materialRules,
  type Pourable,
  type PourRules,
  pourRules,
  spill,
  type ThingElements,
  FACT_WETNESS as WET,
  type Wetness,
  type WorldElements,
} from "@clockgrove/domain";

/** How each class takes water: soaks it up, takes it slowly, or sheds it. */
const SOAKING: Readonly<Record<ElementClass, "absorbent" | "porous" | "shedding">> = {
  tinder: "absorbent",
  cloth: "absorbent",
  wood: "porous",
  wax: "shedding",
  leather: "porous",
  hard: "shedding",
};

/** Intervals a fuel burns before it is ash (decision: the order paper, cloth and wood burn through). */
const BURN_INTERVALS: Partial<Readonly<Record<ElementClass, number>>> = {
  tinder: 1,
  cloth: 2,
  wood: 3,
};

/** Ash keeps one part in a hundred of the fuel's mass (decision: the usual ash content of wood). */
const ASH_PARTS = 100;
export function ashMass(grams: number) {
  return Math.max(1, Math.floor(grams / ASH_PARTS));
}

export function soaksIn(pour: PourRules) {
  return pour.wets || pour.burns;
}

/** What the pack says of its things and places, fixed for the game. */
export interface ElementRules {
  readonly fire: boolean;
  readonly pours: Readonly<Record<string, PourRules>>;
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
  readonly movingWater?: ReadonlySet<string>;
  readonly water: ReadonlyMap<string, string>;
  readonly start: Elements;
}

/** Where a thing is now: its place, its container and the person carrying it. */
export interface Where {
  readonly waterSensitiveLight?: true;
  readonly floatingAt?: number;
  readonly spaceId: string;
  readonly container?: string;
  readonly holder?: string;
}

interface ElementFact {
  readonly subject: string;
  readonly fact: string;
  readonly status: string;
  readonly value?: string | number | readonly string[];
}

function value(facts: readonly ElementFact[], subject: string, fact: string) {
  return facts.find((record) => record.subject === subject && record.fact === fact)?.value;
}

interface ElementPolicy {
  readonly entities: readonly {
    readonly id: string;
    readonly material?: string;
    readonly waterSensitiveLight?: boolean;
  }[];
  readonly amounts?: AmountsPolicy;
  readonly facts?: readonly ElementFact[];
  readonly elementClasses?: readonly {
    readonly material: string;
    readonly class?: ElementClass;
  }[];
  readonly fire?: true | undefined;
}

/** Private turn games expose only materials their own sort classifies. */
export function turnElementRules(
  policy: ElementPolicy,
  bodies: ReadonlySet<string>,
  fireproof: Iterable<string> = [],
) {
  const classes = new Map(
    policy.elementClasses?.map(({ material, class: kind }) => [material, kind] as const),
  );
  return compileElements(policy, bodies, fireproof, (id) => classes.get(id));
}

/**
 * The pack's element rules, or undefined when no thing has a known material, a capacity,
 * a water-sensitive light or a state. An unknown material is left alone.
 * `bodies`, the game's characters, are no things.
 * What the game's own rules protect (`fireproof`) never burns, not even from the start.
 */
export function elementRules(
  policy: ElementPolicy,
  bodies: ReadonlySet<string> = new Set(),
  fireproof: Iterable<string> = [],
): ElementRules | undefined {
  return compileElements(policy, bodies, fireproof, (id) =>
    hasMaterial(id, policy.amounts) ? materialRules(id, policy.amounts).element : undefined,
  );
}

function compileElements(
  policy: ElementPolicy,
  bodies: ReadonlySet<string>,
  fireproof: Iterable<string>,
  elementOf: (id: string) => ElementClass | undefined,
): ElementRules | undefined {
  const facts = policy.facts ?? [];
  const fire = policy.fire === true;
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
    BURN_INTERVALS[kind] !== undefined &&
    !shielded.has(id) &&
    (!unburnable.has(id) || sealedHeat.has(id));
  const materials = new Map<string, ElementClass>();
  const capacity = new Map<string, number>();
  const declared = new Set<string>();
  const things: Record<string, ThingElements> = {};
  const tracked: string[] = [];
  for (const { id, material: physical, waterSensitiveLight } of policy.entities) {
    if (bodies.has(id)) continue;
    const material = value(facts, id, "material") ?? physical;
    const kind = typeof material === "string" ? elementOf(material) : undefined;
    const holds = value(facts, id, "capacity");
    const wetness = value(facts, id, "wetness") as Wetness | undefined;
    let heat = value(facts, id, "heat") as Heat | undefined;
    if (
      !waterSensitiveLight &&
      !kind &&
      holds === undefined &&
      wetness === undefined &&
      heat === undefined
    )
      continue;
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
    pours: pourRules(policy.amounts),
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
  /** Living worlds recheck even an anonymous author's fire, including at burnout. */
  readonly fireWithheld?: (id: string, setter: string | undefined) => boolean;
  /** Whether another visitor claimed the thing and has not let `by` damage it. */
  readonly spared: (id: string, by: string) => boolean;
  /** Reserve the consequences of a living support burning out before committing ash. */
  readonly burnThrough?: (
    id: string,
    setter: string | undefined,
    carrier: string | undefined,
  ) => boolean;
  /** Sample immersion before the sun can dry the outer layer. */
  readonly soaked?: (id: string) => void;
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

function quenched(thing: ThingElements): ThingElements {
  return { ...unlit(thing), heat: "charred" };
}

/** A setback puts out carried fires without wetting the fuel. */
export function extinguishCarried(
  elements: WorldElements,
  carried: ReadonlySet<string>,
): WorldElements {
  let things: Draft | undefined;
  for (const { id, sealed } of elements.fuels) {
    const thing = elements.things[id];
    if (!carried.has(id) || !thing || !burning(thing) || sealed.includes("heat")) continue;
    things ??= { ...elements.things };
    things[id] = quenched(thing);
  }
  return things ? { ...elements, things } : elements;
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
  by: string,
  changes: ElementChange[],
) {
  // A fire the author sealed never goes out.
  if (rules.sealed.heat.has(id)) return;
  draft[id] = quenched(draft[id]!);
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
  if (rules.fire && dry && BURN_INTERVALS[kind] && !rules.unburnable.has(id)) {
    draft[id] = { ...now, heat: "burning", burnt: 0, was: thing.heat, ...(by && { by }) };
    changes.push({ kind: "caught", objectId: id });
  } else if (now.heat !== "charred") draft[id] = { ...now, heat: "hot" };
}

/** Empty a holder onto the ground at `spaceId`, on record. */
function empty(
  rules: ElementRules,
  draft: Draft,
  spilled: Elements["spilled"][number][],
  changes: ElementChange[],
  id: string,
  spaceId: string,
) {
  const { holds, amount, ...rest } = draft[id]!;
  draft[id] = rest;
  if (!holds || !amount) return;
  const soaked = soaksIn(rules.pours[holds]!);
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
      empty(rules, draft, spilled, changes, id, place.spaceId);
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

/** World conditions at an exposure boundary. Rain and cold can coincide. */
export interface ElementClimate {
  readonly rain: boolean;
  readonly sun: boolean;
  readonly chill?: "cold" | "freezing";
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
  exposure: "immediate" | "turn" | ElementClimate = "turn",
):
  | {
      readonly ok: true;
      readonly elements: Elements;
      readonly changes: readonly ElementChange[];
      readonly exposures?: readonly MaterialExposure[];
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
    const hot =
      (exposure === "turn" || !draft[act.objectId]?.ash) &&
      (act.lit || burning(draft[act.objectId]));
    if (!hot || !rules.materials.has(act.targetId) || draft[act.targetId]?.ash)
      return { ok: false, code: "no-effect" };
    const lit = burning(draft[act.targetId]);
    if (world.fireWithheld?.(act.targetId, world.actor)) return { ok: false, code: "upholds" };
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
      const pour = rules.pours[substance]!;
      const soaked = soaksIn(pour);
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
      if (onto !== "ground") {
        if (pour.wets) wetter(rules, draft, onto, "soak");
        if (pour.extinguishes && world.was.get(onto)?.waterSensitiveLight && !burning(draft[onto]))
          changes.push({ kind: "put-out", objectId: onto, by: substance });
        if (burning(draft[onto])) {
          if (pour.extinguishes) putOut(rules, draft, onto, substance, changes);
          else if (pour.burns && !rules.sealed.heat.has(onto)) {
            if (world.fireWithheld?.(onto, world.actor) || upheld(onto, world.actor))
              return { ok: false, code: "upholds" };
            draft[onto] = { ...draft[onto]!, burnt: 0 };
          }
        }
      }
    }
  }
  if (exposure === "immediate")
    return { ok: true, elements: { things: draft, spilled }, changes, burned };

  const exposures: MaterialExposure[] = [];
  const weatherAt = (at: Where) => {
    const exposed = at.container === undefined;
    const authored = rules.sky.get(at.spaceId);
    const outside = exposed && authored !== "covered";
    const weather = exposure === "turn" ? undefined : exposure;
    const rain = outside && (authored === "rain" || (authored !== "sun" && !!weather?.rain));
    const sun = outside && (authored === "sun" || (authored !== "rain" && !!weather?.sun));
    const chill = outside && authored !== "sun" ? weather?.chill : undefined;
    const water = rules.water.get(at.spaceId);
    const immersed =
      at.floatingAt === undefined &&
      (water === "deep" || (water === "shallow" && at.holder === undefined && exposed));
    return {
      rain,
      sun: sun && !(immersed && rules.movingWater?.has(at.spaceId)),
      chill,
      immersed,
      water,
    };
  };
  for (const [id, at] of where) {
    if (!at.waterSensitiveLight || burning(draft[id])) continue;
    const { rain, immersed } = weatherAt(at);
    if (rain || immersed)
      changes.push({ kind: "put-out", objectId: id, by: rain ? "rain" : "water" });
  }
  // At a world boundary water quenches before any heat travels, in either tracking order.
  // The turn game takes its source list before the weather acts.
  const survives = (id: string) => {
    if (exposure === "turn" || rules.sealed.heat.has(id)) return true;
    const { rain, immersed } = weatherAt(where.get(id)!);
    return !rain && !immersed;
  };
  // Fires that burned before this turn and still do: one the act lit spreads from next turn on.
  const alight = (id: string) => burning(before.things[world.pieces.get(id) ?? id]);
  const setter = (fire: string) => draft[fire]!.by ?? world.placedBy(fire);
  const spared = (id: string, ...parties: (string | undefined)[]) =>
    parties.some((by) => by !== undefined && world.spared(id, by));
  const withheld = (id: string, fire: string) => {
    const carrier = world.placedBy(fire);
    const by = draft[fire]!.by;
    return world.fireWithheld
      ? world.fireWithheld(id, by ?? carrier) || (by !== undefined && spared(id, carrier))
      : spared(id, by, carrier);
  };
  const fires = rules.fire
    ? rules.tracked.filter(
        (id) =>
          where.has(id) &&
          alight(id) &&
          burning(draft[id]) &&
          survives(id) &&
          (!world.fireWithheld || !withheld(id, id)),
      )
    : [];
  for (const id of rules.tracked) {
    const at = where.get(id);
    const thing = draft[id];
    if (!at || !thing || thing.ash) continue;
    if (exposure !== "turn" && !rules.materials.has(id)) continue;
    const placer = world.placedBy(id);
    const kept = spared(id, placer);
    const { rain, sun, chill, immersed, water } = weatherAt(at);
    const was = burning(thing);
    // Water always puts a fire out; otherwise it leaves a spared thing as it is.
    if (!kept || was) {
      let soaked = false;
      if (rain) soaked = wetter(rules, draft, id, "rain") || soaked;
      if (immersed) soaked = wetter(rules, draft, id, "soak") || soaked;
      else if (water === "shallow") wetter(rules, draft, id, "splash");
      if (water === "deep" && immersed && draft[id]?.wetness === "soaked") world.soaked?.(id);
      if (was && soaked) {
        putOut(rules, draft, id, rain ? "rain" : "water", changes);
        continue;
      }
    }
    const exposed = draft[id]!;
    if (sun && !kept) {
      drier(rules, draft, id);
      warm(rules, draft, id);
    }
    if (!kept && chill) {
      const heat = draft[id]!.heat;
      if (heat === "hot" || heat === "warm" || (heat === "cold" && chill === "freezing"))
        set(rules, draft, id, {
          heat: heat === "hot" ? "warm" : heat === "warm" ? "cold" : "frozen",
        });
    }
    // A nearby fire can change the same readings again within this interval.
    if (exposure !== "turn" && (sun || chill)) {
      const current = draft[id]!;
      const dried = sun && current.wetness !== exposed.wetness;
      const temperature =
        current.heat === exposed.heat
          ? undefined
          : sun
            ? "warmed"
            : current.heat === "frozen"
              ? "froze"
              : "cooled";
      if (dried || temperature)
        exposures.push({
          objectId: id,
          ...(dried && { dried }),
          ...(temperature && { temperature }),
        });
    }
    const near = fires.filter(
      (other) =>
        other !== id && where.get(other)!.spaceId === at.spaceId && !kept && !withheld(id, other),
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
    const turns = BURN_INTERVALS[rules.materials.get(id)!] ?? 1;
    if (burnt < turns) {
      draft[id] = { ...thing, burnt };
      continue;
    }
    if (world.burnThrough && !world.burnThrough(id, thing.by, world.placedBy(id))) continue;
    const { burnt: _, by, ...rest } = thing;
    const responsible = setter(id);
    // The turn game remembers the heat to restore. Living ash is always dry and cold on return.
    const remains = exposure === "turn" ? rest : { ...unlit(thing), wetness: "dry" as const };
    draft[id] = { ...remains, heat: "charred", ash: true };
    const grams = world.mass(id);
    const ash = grams === undefined ? undefined : ashMass(grams);
    burned.push({ objectId: id, ...(by && { by }), ...(ash !== undefined && { ashGrams: ash }) });
    changes.push({
      kind: "burned",
      ...(exposure !== "turn" && responsible && { setter: responsible }),
      objectId: id,
      ...(grams !== undefined && { ashGrams: ash!, goneGrams: grams - ash! }),
    });
    empty(rules, draft, spilled, changes, id, where.get(id)!.spaceId);
  }
  return {
    ok: true,
    elements: { things: draft, spilled },
    changes,
    burned,
    ...(exposures.length && { exposures }),
  };
}

function warm(rules: ElementRules, draft: Draft, id: string) {
  const { heat } = draft[id]!;
  if (heat === "frozen" || heat === "cold")
    set(rules, draft, id, { heat: heat === "frozen" ? "cold" : "warm" });
}
