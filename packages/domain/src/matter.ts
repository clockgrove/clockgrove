// package-export: *
import { z } from "zod";
import type { AmountsPolicy } from "./amounts.js";
import type { ElementClass } from "./elements.js";
export const FACT_SIZES = ["palm", "hand", "armful", "two-person", "fixed"] as const;

export interface SurfaceNumbers {
  readonly frictionMilli: number;
  readonly restitutionMilli: number;
}

/**
 * The closed list of material classes, with friction and restitution in integer thousandths.
 * The numbers are a recorded decision of #1759: typical engine values. `generic` (0.5 friction,
 * 0.2 restitution) is the default clients already used.
 */
export const MATERIAL_CLASSES = Object.freeze({
  generic: Object.freeze({ frictionMilli: 500, restitutionMilli: 200 }),
  ice: Object.freeze({ frictionMilli: 30, restitutionMilli: 100 }),
  rubber: Object.freeze({ frictionMilli: 900, restitutionMilli: 800 }),
  wood: Object.freeze({ frictionMilli: 500, restitutionMilli: 300 }),
  metal: Object.freeze({ frictionMilli: 400, restitutionMilli: 150 }),
  stone: Object.freeze({ frictionMilli: 600, restitutionMilli: 150 }),
  glass: Object.freeze({ frictionMilli: 300, restitutionMilli: 250 }),
  fabric: Object.freeze({ frictionMilli: 700, restitutionMilli: 50 }),
  soil: Object.freeze({ frictionMilli: 800, restitutionMilli: 50 }),
  plastic: Object.freeze({ frictionMilli: 400, restitutionMilli: 400 }),
} as const satisfies Record<string, SurfaceNumbers>);

export type MaterialClass = keyof typeof MATERIAL_CLASSES;

type Base = "loose" | "cloth" | "wood" | "bone" | "clay" | "glass" | "stone" | "metal" | "generic";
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
const KINDS: Readonly<Record<Base, KindRules>> = {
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
  generic: {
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

export interface MaterialRules extends KindRules, SurfaceNumbers {
  readonly element: ElementClass;
  readonly rigid: boolean;
  readonly skill: string;
  readonly mendedBy: readonly string[];
  /** Force band for the original strike and pry scale. */
  readonly strikeHardness?: number;
}

const defaults = new Map<string, MaterialRules>();
function common(base: Base, surface: MaterialClass, element: ElementClass, ids: readonly string[]) {
  for (const id of ids)
    defaults.set(
      id,
      Object.freeze({
        ...KINDS[base],
        ...MATERIAL_CLASSES[surface],
        element,
        rigid: base !== "loose" && base !== "cloth",
        skill: base,
        mendedBy: Object.freeze(ids),
        strikeHardness: id === "steel" ? 2 : id === "glass" ? 0 : 1,
      }),
    );
}
common("loose", "soil", "hard", [
  "sand",
  "grain",
  "flour",
  "soil",
  "earth",
  "dust",
  "salt",
  "gravel",
  "meal",
  "powder",
  "loose",
]);
common("cloth", "fabric", "cloth", [
  "cloth",
  "linen",
  "wool",
  "cotton",
  "silk",
  "leather",
  "rope",
  "hemp",
  "canvas",
  "paper",
  "fabric",
]);
common("wood", "wood", "wood", [
  "wood",
  "oak",
  "pine",
  "elm",
  "beech",
  "birch",
  "timber",
  "plank",
  "wicker",
  "willow",
  "ash",
]);
common("bone", "generic", "leather", ["bone", "horn", "antler", "ivory", "shell"]);
common("clay", "generic", "hard", [
  "clay",
  "pottery",
  "ceramic",
  "earthenware",
  "porcelain",
  "terracotta",
  "stoneware",
]);
common("glass", "glass", "hard", ["glass", "crystal"]);
common("stone", "stone", "hard", ["stone", "rock", "granite", "marble", "slate", "flint", "brick"]);
common("metal", "metal", "hard", [
  "metal",
  "iron",
  "steel",
  "bronze",
  "copper",
  "brass",
  "tin",
  "lead",
  "silver",
  "gold",
]);

common("generic", "generic", "hard", ["generic"]);
for (const id of ["rubber", "plastic", "ice"] as const) common("generic", id, "hard", [id]);
common("generic", "generic", "wax", ["wax", "beeswax", "tallow"]);
common("generic", "generic", "tinder", ["straw"]);
for (const [id, element] of [
  ["paper", "tinder"],
  ["leather", "leather"],
] as const)
  defaults.set(id, Object.freeze({ ...defaults.get(id)!, element }));

export const MATERIAL_KINDS = Object.freeze([...defaults.keys()]);
export type MaterialKind = string;
export function hasMaterial(id: string, amounts?: AmountsPolicy): boolean {
  return (
    defaults.has(id) ||
    (Array.isArray(amounts?.materials) && amounts.materials.some((row) => row?.id === id))
  );
}

/** Exact ids only. Validation reports unresolved ids before play. */
export function materialRules(id: string, amounts?: AmountsPolicy): MaterialRules {
  const own = defaults.get(id);
  const row = amounts?.materials?.find((entry) => entry.id === id);
  const base = own ?? defaults.get("generic")!;
  if (!row) return base;
  return {
    ...base,
    hardness: row.hardness ?? base.hardness,
    strikeHardness: row.hardness ?? base.strikeHardness ?? base.hardness,
    brittle: row.brittle ?? base.brittle,
    bears: row.bears ?? base.bears,
    wear: row.wear ?? base.wear,
    rigid: row.rigid ?? base.rigid,
    frictionMilli: row.frictionMilli ?? base.frictionMilli,
    restitutionMilli: row.restitutionMilli ?? base.restitutionMilli,
    element: row.element ?? base.element,
    skill: own?.skill ?? id,
    mendedBy: row.mendedBy ?? own?.mendedBy ?? [id],
  };
}

/** Bake a pack override into a new body's physics for projections without a policy. */
export function materialSurface(id: string, amounts?: AmountsPolicy): SurfaceNumbers | undefined {
  if (!amounts?.materials?.some((row) => row.id === id)) return;
  const { frictionMilli, restitutionMilli } = materialRules(id, amounts);
  return { frictionMilli, restitutionMilli };
}

export interface PourRules {
  readonly wets: boolean;
  readonly burns: boolean;
  readonly extinguishes: boolean;
}
const pours = {
  water: { wets: true, burns: false, extinguishes: true },
  oil: { wets: false, burns: true, extinguishes: false },
  grain: { wets: false, burns: false, extinguishes: false },
};
export function pourRules(
  amounts?: Pick<AmountsPolicy, "pours">,
): Readonly<Record<string, PourRules>> {
  return Object.fromEntries([
    ...Object.entries(pours),
    ...(amounts?.pours ?? []).map(({ id, ...rules }) => [id, rules]),
  ]);
}

// Same declaration count and id length as amount kinds and plain facts.
export const materialId = z
  .string()
  .min(1)
  .max(120)
  .refine((id) => id.trim() === id && !/[\r\n\u2028\u2029]/u.test(id));
export const poursSchema = z
  .array(
    z
      .strictObject({
        id: materialId,
        wets: z.boolean(),
        burns: z.boolean(),
        extinguishes: z.boolean(),
      })
      .readonly(),
  )
  .max(64)
  .refine((rows) => new Set(rows.map((row) => row.id)).size === rows.length)
  .readonly();

/** The kinds of part a structure is built of. */
export const PART_KINDS = ["post", "beam", "panel", "floor", "door"] as const;
export type PartKind = (typeof PART_KINDS)[number];

/** Decision (#1959): "a few dozen parts", with room for a 40-part building. */
export const STRUCTURE_PARTS = 64;

/** One part of a structure: a visitor-policy thing, what holds it up and what it bears. */
export interface StructurePart {
  readonly id: string;
  readonly part: PartKind;
  /** Loose until fitted at the site. All parts for an interior must stand to enter. */
  readonly build?: { readonly site: string; readonly interior: string } | undefined;
  /** The parts that carry its weight; none, it stands on the ground. */
  readonly restsOn: readonly string[];
  /** The parts it hangs from when nothing it rests on still stands. */
  readonly joinedTo: readonly string[];
  /** The load in grams it bears on top of its own mass. */
  readonly bears: number;
}
