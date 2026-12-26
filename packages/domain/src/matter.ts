// package-export: *
export const FACT_SIZES = ["palm", "hand", "armful", "two-person", "fixed"] as const;

/** Kinds of material, softest first; `mends` lists the kinds a body knows how to mend. */
export const MATERIAL_KINDS = [
  "loose",
  "cloth",
  "wood",
  "bone",
  "clay",
  "glass",
  "stone",
  "metal",
] as const;
export type MaterialKind = (typeof MATERIAL_KINDS)[number] | "other";

const MATERIAL_WORDS: Readonly<Record<(typeof MATERIAL_KINDS)[number], readonly string[]>> = {
  loose: ["sand", "grain", "flour", "soil", "earth", "dust", "salt", "gravel", "meal", "powder"],
  cloth: ["cloth", "linen", "wool", "cotton", "silk", "leather", "rope", "hemp", "canvas", "paper"],
  wood: ["wood", "oak", "pine", "elm", "beech", "birch", "timber", "plank", "wicker", "willow"],
  bone: ["bone", "horn", "antler", "ivory", "shell"],
  clay: ["clay", "pottery", "ceramic", "earthenware", "porcelain", "terracotta", "stoneware"],
  glass: ["glass", "crystal"],
  stone: ["stone", "rock", "granite", "marble", "slate", "flint", "brick"],
  metal: ["metal", "iron", "steel", "bronze", "copper", "brass", "tin", "lead", "silver", "gold"],
};

/** The hardest kind a `material` phrase names by its words, or `other` when it names none. */
export function materialKind(material: string): MaterialKind {
  const words = material.toLowerCase().split(/[^a-z]+/u);
  for (let index = MATERIAL_KINDS.length - 1; index >= 0; index -= 1) {
    const kind = MATERIAL_KINDS[index]!;
    if (MATERIAL_WORDS[kind].some((word) => words.includes(word))) return kind;
  }
  return "other";
}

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
