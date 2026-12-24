import { fail } from "./errors.js";
import { FACT_STATUSES, type PlainFactRecord } from "./facts.js";
import { array, compareText, exact, text } from "./validation/shape.js";

/** How a material takes water and fire, each class with what it means to whoever sorts one. */
export const ELEMENT_CLASSES = [
  { name: "tinder", means: "Soaks through at once and burns away fast, like paper or straw." },
  { name: "cloth", means: "Soaks through at once and burns, like linen or rope." },
  { name: "wood", means: "Takes water slowly and burns long, like timber." },
  { name: "wax", means: "Sheds water, softens when hot and does not burn." },
  { name: "leather", means: "Takes water slowly and does not burn, like hide or bone." },
  { name: "hard", means: "Sheds water and neither burns nor softens, like metal, stone or glass." },
] as const;
export type ElementClass = (typeof ELEMENT_CLASSES)[number]["name"];

/** One material's class. Without `class` it was asked and got no usable answer: never asked again. */
export interface ElementClassRecord {
  /** The `material` fact's phrase, exactly. */
  readonly material: string;
  readonly status: (typeof FACT_STATUSES)[number];
  readonly class?: ElementClass;
}

/** Asks a model which class a material is of. */
export interface MaterialSortPort {
  sort(request: {
    readonly material: string;
    readonly classes: typeof ELEMENT_CLASSES;
  }): Promise<
    | { readonly kind: "chosen"; readonly label: string }
    | { readonly kind: "failed"; readonly code: string }
  >;
  /** How many calls one build may make: a nonnegative safe integer. */
  readonly budget: number;
}

const isElementClass = (value: unknown): value is ElementClass =>
  ELEMENT_CLASSES.some(({ name }) => name === value);

/** `manifest.elementClasses`: one entry per material, sorted by material. */
export function parseElementClasses(manifest: Record<string, unknown>): ElementClassRecord[] {
  if (!Object.hasOwn(manifest, "elementClasses")) return [];
  const entries = array(manifest.elementClasses, "manifest.elementClasses").map(
    (raw, index): ElementClassRecord => {
      const loc = `manifest.elementClasses[${index}]`;
      const entry = exact(raw, ["material", "status"], ["class"], loc);
      const material = text(entry.material, `${loc}.material`);
      const status = FACT_STATUSES.find((status) => status === entry.status);
      if (!status)
        return fail("MALFORMED_SOURCE", `${loc}.status`, "expected proposed, confirmed or sealed");
      if (!Object.hasOwn(entry, "class")) {
        if (status !== "proposed")
          fail("MALFORMED_SOURCE", `${loc}.class`, `a ${status} material needs a class`);
        return { material, status };
      }
      if (!isElementClass(entry.class))
        return fail("MALFORMED_SOURCE", `${loc}.class`, "expected an element class");
      return { material, status, class: entry.class };
    },
  );
  entries.forEach((entry, index) => {
    const order = index === 0 ? 1 : compareText(entry.material, entries[index - 1]!.material);
    if (order === 0)
      fail("DUPLICATE_IDENTITY", `manifest.elementClasses[${index}]`, "duplicate material");
    if (order < 0) fail("MALFORMED_SOURCE", `manifest.elementClasses[${index}]`, "not sorted");
  });
  return entries;
}

/** The distinct materials `facts` name that no class sorts: the element rules leave them alone. */
export function unsortedMaterials(
  facts: readonly PlainFactRecord[],
  record: readonly ElementClassRecord[],
): string[] {
  const sorted = new Set(record.flatMap((entry) => (entry.class ? [entry.material] : [])));
  const materials = facts.flatMap(({ fact, value }) =>
    fact === "material" && typeof value === "string" && !sorted.has(value) ? [value] : [],
  );
  return [...new Set(materials)].sort(compareText);
}

/** Each material's answer per port, from the moment it is first asked for, so none is asked twice. */
const asked = new WeakMap<MaterialSortPort, Map<string, Promise<ElementClass | undefined>>>();

async function sortOne(port: MaterialSortPort, material: string) {
  try {
    const answer = await port.sort({ material, classes: ELEMENT_CLASSES });
    if (answer.kind === "chosen" && isElementClass(answer.label)) return answer.label;
  } catch {
    // A failed call records the material as asked, without a class.
  }
  return undefined;
}

/**
 * One call per material of `facts` the record lacks, while the budget lasts; each is recorded
 * proposed, with the answer when it is a class. Returns the merged, sorted record.
 */
export async function sortMaterials(
  facts: readonly PlainFactRecord[],
  record: readonly ElementClassRecord[],
  port: MaterialSortPort | undefined,
): Promise<ElementClassRecord[]> {
  const result = record.map((entry) => ({ ...entry }));
  if (!port) return result;
  if (!(Number.isSafeInteger(port.budget) && port.budget >= 0))
    fail("MALFORMED_SOURCE", "ports.materialSort.budget", "expected a nonnegative integer");
  let answers = asked.get(port);
  if (!answers) asked.set(port, (answers = new Map()));
  const known = new Set(record.map(({ material }) => material));
  let calls = 0;
  for (const material of unsortedMaterials(facts, record)) {
    if (known.has(material)) continue;
    let answer = answers.get(material);
    if (!answer) {
      if (calls >= port.budget) continue;
      calls += 1;
      answer = sortOne(port, material);
      answers.set(material, answer);
    }
    const chosen = await answer;
    result.push({ material, status: "proposed", ...(chosen && { class: chosen }) });
  }
  return result.sort((left, right) => compareText(left.material, right.material));
}
