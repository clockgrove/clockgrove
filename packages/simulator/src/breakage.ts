import { FACT_SIZES, type MaterialKind, materialKind } from "@clockgrove/world-pack-sdk";

/** A thing's condition, in named steps; a broken thing is replaced by its pieces. */
export const CONDITION_STEPS = ["whole", "marked", "cracked", "broken"] as const;
export type ConditionStep = (typeof CONDITION_STEPS)[number];

/** A thing's matter: its mass in grams and its `material` phrase. */
export interface Matter {
  readonly mass: number;
  readonly material: string;
}

type Size = (typeof FACT_SIZES)[number];

interface KindRules {
  /** Rank by hardness: a harder tool marks a softer thing more. */
  readonly hardness: number;
  /** Steps a fall adds, and a blow adds on top of its force. */
  readonly brittle: number;
  /** Multiples of its own mass a container bears before a load strains it. */
  readonly bears: number;
  /** Uses as a tool that wear it one step. */
  readonly wear: number;
  readonly piece?: string;
  readonly pieces: number;
  readonly heap: string;
  /** Per mille of the mass that goes to the heap when it breaks into pieces. */
  readonly heapShare: number;
}

// Decisions (#1956): chosen so a 3 kg iron hammer cracks a wooden door in one blow and breaks it
// in two, a dropped glass breaks, a dropped clay cup cracks, and wood and metal survive a fall.
const KINDS: Readonly<Record<MaterialKind, KindRules>> = {
  loose: { hardness: 0, brittle: 3, bears: 1, wear: 1, pieces: 0, heap: "heap", heapShare: 1000 },
  cloth: {
    hardness: 0,
    brittle: 0,
    bears: 4,
    wear: 3,
    piece: "scrap",
    pieces: 2,
    heap: "threads",
    heapShare: 0,
  },
  wood: {
    hardness: 1,
    brittle: 0,
    bears: 10,
    wear: 8,
    piece: "board",
    pieces: 2,
    heap: "splinters",
    heapShare: 200,
  },
  bone: {
    hardness: 2,
    brittle: 1,
    bears: 6,
    wear: 6,
    piece: "piece",
    pieces: 2,
    heap: "splinters",
    heapShare: 100,
  },
  clay: {
    hardness: 2,
    brittle: 2,
    bears: 4,
    wear: 4,
    piece: "sherd",
    pieces: 3,
    heap: "grit",
    heapShare: 100,
  },
  glass: {
    hardness: 3,
    brittle: 3,
    bears: 2,
    wear: 4,
    piece: "shard",
    pieces: 2,
    heap: "grit",
    heapShare: 200,
  },
  stone: {
    hardness: 4,
    brittle: 0,
    bears: 20,
    wear: 20,
    piece: "chunk",
    pieces: 2,
    heap: "rubble",
    heapShare: 200,
  },
  metal: {
    hardness: 4,
    brittle: 0,
    bears: 20,
    wear: 20,
    piece: "piece",
    pieces: 2,
    heap: "filings",
    heapShare: 0,
  },
  other: {
    hardness: 1,
    brittle: 0,
    bears: 8,
    wear: 10,
    piece: "piece",
    pieces: 2,
    heap: "crumbs",
    heapShare: 0,
  },
};

/** The felt mass bands of plain facts: under 1 kg, 5 kg, 25 kg, and above. */
function band(mass: number) {
  return mass < 1000 ? 0 : mass < 5000 ? 1 : mass < 25000 ? 2 : 3;
}

const clamp = (steps: number) => Math.max(0, Math.min(3, steps));

/** Steps a blow with `tool` moves `target`: the tool's mass and hardness against its material. */
export function blowSteps(tool: Matter, target: Matter): number {
  const by = KINDS[materialKind(tool.material)];
  const on = KINDS[materialKind(target.material)];
  return clamp(band(tool.mass) + Math.sign(by.hardness - on.hardness) + on.brittle);
}

/** Steps a fall from the hand moves a thing: its brittleness, one more at 25 kg or above. */
export function fallSteps(thing: Matter): number {
  return clamp(KINDS[materialKind(thing.material)].brittle + (thing.mass >= 25000 ? 1 : 0));
}

/** Steps a load of `load` grams moves a container: one at its bearing, two at twice, three at four times. */
export function loadSteps(container: Matter, load: number): number {
  const bears = container.mass * KINDS[materialKind(container.material)].bears;
  return load > 4 * bears ? 3 : load > 2 * bears ? 2 : load > bears ? 1 : 0;
}

/** Steps a tool wears after its `uses`th use: one every so many uses, by its material. */
export function wearSteps(tool: Matter, uses: number): number {
  return uses % KINDS[materialKind(tool.material)].wear === 0 ? 1 : 0;
}

/** The step `steps` past `step`, stopping at broken. */
export function stepOn(step: ConditionStep, steps: number): ConditionStep {
  return CONDITION_STEPS[Math.min(3, CONDITION_STEPS.indexOf(step) + steps)]!;
}

/** The step an authored `condition` fact names, or whole when it names none. */
export function authoredStep(condition: unknown): ConditionStep {
  const found = CONDITION_STEPS.find((step) => step === condition);
  return found ?? "whole";
}

/** The `condition` fact's value for a step: a mended thing shows it was mended. */
export function conditionValue(step: ConditionStep, mended: boolean): string {
  if (!mended) return step;
  return step === "whole" ? "mended" : `${step}, once mended`;
}

/** One piece a broken thing leaves: an ordinary thing, or the one heap of its loose matter. */
export interface PieceSpec {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly mass: number;
  readonly material: string;
  readonly size?: Size;
  readonly heap: boolean;
}

const SMALLER: Readonly<Record<Size, Size>> = {
  palm: "palm",
  hand: "palm",
  armful: "hand",
  "two-person": "armful",
  fixed: "armful",
};

/** Pieces of at least this mass break into pieces again, up to this depth; smaller ones into a heap. */
export const PIECE_MASS = 1000;
export const PIECE_DEPTH = 2;

/**
 * The pieces `thing` breaks into, by its material: so many pieces and a heap of the rest, or one
 * heap of loose matter. Masses are whole grams; the remainder goes to the first piece, so they
 * add up to the whole exactly. Ids are `<thing>.piece-<n>` and `<thing>.heap`, or, when one of
 * those is in `taken`, `<thing>.broken-<k>.piece-<n>` with the first `k` that frees them all.
 */
export function piecesOf(
  thing: Matter & { readonly id: string; readonly name: string; readonly size?: Size },
  depth: number,
  taken: ReadonlySet<string> = new Set(),
): PieceSpec[] {
  for (let k = 1; ; k += 1) {
    const stem = k === 1 ? thing.id : `${thing.id}.broken-${k}`;
    const pieces = piecesAt(thing, depth, stem);
    if (!pieces.some(({ id }) => taken.has(id))) return pieces;
  }
}

function piecesAt(
  thing: Matter & { readonly id: string; readonly name: string; readonly size?: Size },
  depth: number,
  stem: string,
): PieceSpec[] {
  const kind = materialKind(thing.material);
  const rules = KINDS[kind];
  const size = thing.size && SMALLER[thing.size];
  const heapOnly =
    kind === "loose" ||
    !rules.piece ||
    (depth > 0 && (thing.mass < PIECE_MASS || depth >= PIECE_DEPTH));
  const from = `from the ${thing.name.toLowerCase()}`;
  const heap = (mass: number): PieceSpec => ({
    id: `${stem}.heap`,
    name: rules.heap,
    description: `A heap of ${rules.heap} ${from}.`,
    mass,
    material: thing.material,
    ...(size && { size }),
    heap: true,
  });
  if (heapOnly) return [heap(thing.mass)];
  const heapMass = Math.floor((thing.mass * rules.heapShare) / 1000);
  const each = Math.floor((thing.mass - heapMass) / rules.pieces);
  const pieces: PieceSpec[] = [];
  for (let n = 1; n <= rules.pieces; n += 1) {
    const mass = n === 1 ? thing.mass - heapMass - each * (rules.pieces - 1) : each;
    if (mass > 0)
      pieces.push({
        id: `${stem}.piece-${n}`,
        name: rules.piece!,
        description: `A ${rules.piece} ${from}.`,
        mass,
        material: thing.material,
        ...(size && { size }),
        heap: false,
      });
  }
  if (heapMass > 0) pieces.push(heap(heapMass));
  return pieces;
}

/**
 * `total` grams shared in proportion to `weights`, in whole grams that add up to `total` exactly:
 * the remainder goes to the first share. Equal totals give the weights back.
 */
export function shares(total: number, weights: readonly number[]): number[] {
  const sum = weights.reduce((all, weight) => all + weight, 0);
  if (sum === total || sum === 0) return [...weights];
  const parts = weights.map((weight) => Math.floor((total * weight) / sum));
  if (parts.length) parts[0] = parts[0]! + total - parts.reduce((all, part) => all + part, 0);
  return parts;
}

/** Why `mend` cannot mend `target` with `material` and `tool`, or undefined when it can. */
export function mendRefusal(
  target: Matter & { readonly name: string; readonly step: ConditionStep },
  material: Matter & { readonly name: string },
  tool: Matter & { readonly name: string },
  knows: readonly string[],
): { readonly code: string; readonly reason: string } | undefined {
  const kind = materialKind(target.material);
  if (target.step === "whole")
    return { code: "not-damaged", reason: `The ${target.name} needs no mending.` };
  if (materialKind(material.material) !== kind || kind === "loose")
    return {
      code: "wrong-material",
      reason: `The ${material.name} is not the right material to mend the ${target.name}.`,
    };
  if (KINDS[materialKind(tool.material)].hardness === 0)
    return { code: "no-tool", reason: `The ${tool.name} is no tool for mending.` };
  if (!knows.includes(kind))
    return { code: "no-know-how", reason: `You do not know how to mend ${kind}.` };
  return undefined;
}

/** A thing made only of rigid matter, at least an armful, can bar something shut. */
export function canBar(thing: Matter & { readonly size?: string }): boolean {
  const kind = materialKind(thing.material);
  return (
    kind !== "loose" && kind !== "cloth" && (thing.size === "armful" || thing.size === "two-person")
  );
}

/** A thing whose condition, mass or wear changed in play. */
export interface LiveThing {
  readonly step: ConditionStep;
  readonly mended?: true;
  readonly mass: number;
  /** Uses as a tool, for wear. */
  readonly uses: number;
}

/** One change to a thing or a body, citing the journal position of the act that caused it. */
export interface DamageChange {
  readonly cause: number;
  /** The acting visitor's guest id, or whoever set the fire; none for a fire the author set. */
  readonly by?: string;
  readonly act: string;
  /** A thing's pack id, or a visitor's person handle for a body. */
  readonly thing: string;
  readonly how: "blow" | "fall" | "load" | "wear" | "mend" | "restore" | "fire" | "collapse";
  readonly from: string;
  readonly to: string;
  /** What a break left in the thing's place, and what spilled from inside it. */
  readonly pieces?: readonly string[];
  readonly spilled?: readonly string[];
  /** The thing a mend used up. */
  readonly used?: string;
  /** In a collapse: the thing whose change came just before this one; absent for the act's own. */
  readonly after?: string;
  /** For a part that fell: the part it came to rest on (absent: the ground), and its place. */
  readonly on?: string;
  readonly place?: string;
}

/**
 * A broken thing as it was just before it broke, so the world's owner can put it back: with its
 * claim and the visitors its claimer allowed, which it keeps while broken and gets back.
 */
export interface Wreck<Entity> {
  readonly entity: Entity;
  readonly live?: LiveThing;
  readonly pieces: readonly string[];
  /** It burned: it lies there as ash, with no pieces. */
  readonly ash?: true;
  readonly claim?: string;
  readonly allowed?: readonly string[];
}

/** What play has done to things: kept on each turn, rebuilt from the journal. */
export interface DamageBook<Entity> {
  readonly live: ReadonlyMap<string, LiveThing>;
  /** A barred thing and the thing barring it. */
  readonly bars: ReadonlyMap<string, string>;
  /** A claimed thing and its claimer's guest id; pieces keep their whole's claim. */
  readonly claims: ReadonlyMap<string, string>;
  /** The visitors a claimer let damage the thing. */
  readonly allowed: ReadonlyMap<string, readonly string[]>;
  readonly bodies: ReadonlyMap<string, "bruised" | "hurt">;
  readonly wrecks: ReadonlyMap<string, Wreck<Entity>>;
  /** The structure's parts that fell, each as it stood; they stay down until put back. */
  readonly fallen: ReadonlyMap<string, Entity>;
  readonly changes: readonly DamageChange[];
}

export function emptyBook<Entity>(): DamageBook<Entity> {
  return {
    live: new Map(),
    bars: new Map(),
    claims: new Map(),
    allowed: new Map(),
    bodies: new Map(),
    wrecks: new Map(),
    fallen: new Map(),
    changes: [],
  };
}

interface FactEntry {
  readonly subject: string;
  readonly fact: string;
  readonly status: "proposed" | "confirmed" | "sealed";
  readonly value?: number | string | readonly string[];
  readonly secret?: true;
}

/**
 * Every piece each thing with a mass and a material could break into, down to `PIECE_DEPTH`, as
 * pack entities and facts the game holds from the start; a piece is in the world only once its
 * whole breaks.
 */
export function derivePieces<F extends FactEntry>(
  entities: readonly { readonly id: string; readonly name: string }[],
  facts: readonly F[],
  /** Things that never break, such as the game's characters, whose ids are still taken. */
  skip: ReadonlySet<string> = new Set(),
) {
  const entry = (subject: string, fact: string) =>
    facts.find((entry) => entry.subject === subject && entry.fact === fact);
  const value = (subject: string, fact: string) => entry(subject, fact)?.value;
  const pieces = new Map<string, PieceSpec[]>();
  const added: PieceSpec[] = [];
  const taken = new Set(entities.map(({ id }) => id));
  // A piece keeps its whole's secrets: what was hidden of the whole is hidden of its pieces.
  const secret = new Map<string, ReadonlySet<string>>();
  const split = (
    thing: Matter & { readonly id: string; readonly name: string; readonly size?: Size },
    depth: number,
  ) => {
    const made = piecesOf(thing, depth, taken);
    pieces.set(thing.id, made);
    for (const piece of made) {
      taken.add(piece.id);
      secret.set(piece.id, secret.get(thing.id)!);
    }
    for (const piece of made) {
      added.push(piece);
      if (!piece.heap) split(piece, depth + 1);
    }
  };
  for (const { id, name } of entities) {
    if (skip.has(id)) continue;
    const mass = value(id, "mass");
    const material = value(id, "material");
    if (typeof mass !== "number" || typeof material !== "string") continue;
    const size = value(id, "size");
    secret.set(
      id,
      new Set(["condition", "mass", "material", "size"].filter((fact) => entry(id, fact)?.secret)),
    );
    split({ id, name, mass, material, ...(isSize(size) && { size }) }, 0);
  }
  const records = added.flatMap((piece): FactEntry[] => {
    const hidden = secret.get(piece.id)!;
    const record = (fact: string, value: number | string): FactEntry => ({
      subject: piece.id,
      fact,
      status: "confirmed",
      value,
      ...(hidden.has(fact) && { secret: true as const }),
    });
    return [
      ...(piece.heap ? [] : [record("condition", "whole")]),
      record("mass", piece.mass),
      record("material", piece.material),
      ...(piece.size ? [record("size", piece.size)] : []),
    ];
  });
  return { pieces, added, records };
}

const isSize = (value: unknown): value is Size =>
  typeof value === "string" && (FACT_SIZES as readonly string[]).includes(value);
