// package-export: *
import { sentenceName } from "@clockgrove/contracts";
import {
  type AmountsPolicy,
  FACT_SIZES,
  type MaterialRules,
  materialRules,
} from "@clockgrove/domain";

export const PIECE_ARCHETYPE = "clockgrove.piece@1";

/** A thing's condition, in named steps; a broken thing is replaced by its pieces. */
export const CONDITION_STEPS = ["whole", "marked", "cracked", "broken"] as const;
export type ConditionStep = (typeof CONDITION_STEPS)[number];

/** A thing's matter: its mass in grams and its `material` id. */
export interface Matter {
  readonly mass: number;
  readonly material: string;
}

interface NamedMatter extends Matter {
  readonly name: string;
  readonly article?: string;
}

type Size = (typeof FACT_SIZES)[number];

/** The felt mass bands of plain facts: under 1 kg, 5 kg, 25 kg, and above. */
function band(mass: number) {
  return mass < 1000 ? 0 : mass < 5000 ? 1 : mass < 25000 ? 2 : 3;
}

const clamp = (steps: number) => Math.max(0, Math.min(3, steps));

/** Steps a blow with `tool` moves `target`: the tool's mass and hardness against its material. */
export function blowSteps(tool: Matter, target: Matter, amounts?: AmountsPolicy): number {
  const by = materialRules(tool.material, amounts);
  const on = materialRules(target.material, amounts);
  return clamp(band(tool.mass) + Math.sign(by.hardness - on.hardness) + on.brittle);
}

/** Steps a fall from the hand moves a thing: its brittleness, one more at 25 kg or above. */
export function fallSteps(thing: Matter, amounts?: AmountsPolicy): number {
  return clamp(materialRules(thing.material, amounts).brittle + (thing.mass >= 25000 ? 1 : 0));
}

/** Steps a load of `load` grams moves a container: one at its bearing, two at twice, three at four times. */
export function loadSteps(container: Matter, load: number, amounts?: AmountsPolicy): number {
  const bears = container.mass * materialRules(container.material, amounts).bears;
  return load > 4 * bears ? 3 : load > 2 * bears ? 2 : load > bears ? 1 : 0;
}

/** Steps a tool wears after its `uses`th use: one every so many uses, by its material. */
export function wearSteps(tool: Matter, uses: number, amounts?: AmountsPolicy): number {
  return uses % materialRules(tool.material, amounts).wear === 0 ? 1 : 0;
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
  thing: NamedMatter & { readonly id: string; readonly size?: Size },
  depth: number,
  taken: ReadonlySet<string> = new Set(),
  amounts?: AmountsPolicy,
): PieceSpec[] {
  const rules = materialRules(thing.material, amounts);
  for (let k = 1; ; k += 1) {
    const stem = k === 1 ? thing.id : `${thing.id}.broken-${k}`;
    const pieces = piecesAt(thing, depth, stem, rules);
    if (!pieces.some(({ id }) => taken.has(id))) return pieces;
  }
}

function piecesAt(
  thing: NamedMatter & { readonly id: string; readonly size?: Size },
  depth: number,
  stem: string,
  rules: MaterialRules,
): PieceSpec[] {
  const size = thing.size && SMALLER[thing.size];
  const heapOnly = !rules.piece || (depth > 0 && (thing.mass < PIECE_MASS || depth >= PIECE_DEPTH));
  const from = `from ${sentenceName(thing)}`;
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
  target: NamedMatter & { readonly step: ConditionStep },
  material: NamedMatter,
  tool: NamedMatter,
  knows: readonly string[],
  amounts?: AmountsPolicy,
): { readonly code: string; readonly reason: string } | undefined {
  const { mendedBy, skill } = materialRules(target.material, amounts);
  if (target.step === "whole")
    return { code: "not-damaged", reason: `${sentenceName(target, true)} needs no mending.` };
  if (!mendedBy.includes(material.material))
    return {
      code: "wrong-material",
      reason: `${sentenceName(material, true)} is not the right material to mend ${sentenceName(target)}.`,
    };
  if (materialRules(tool.material, amounts).hardness === 0)
    return { code: "no-tool", reason: `${sentenceName(tool, true)} is no tool for mending.` };
  if (!knows.includes(skill) && !knows.includes(target.material))
    return { code: "no-know-how", reason: `You do not know how to mend ${skill}.` };
  return undefined;
}

/** A thing made only of rigid matter, at least an armful, can bar something shut. */
export function canBar(
  thing: Matter & { readonly size?: string },
  amounts?: AmountsPolicy,
): boolean {
  return (
    materialRules(thing.material, amounts).rigid &&
    (thing.size === "armful" || thing.size === "two-person")
  );
}
