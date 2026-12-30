import { ELEMENT_CLASSES, type ElementClass } from "@clockgrove/domain";
import { fail, type Report, readAll, readTogether } from "./errors.js";
import { FACT_STATUSES, type PlainFactRecord } from "./facts.js";
import { array, compareText, exact, text } from "./validation/shape.js";

export { ELEMENT_CLASSES, type ElementClass };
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
export function parseElementClasses(
  manifest: Record<string, unknown>,
  report: Report,
): ElementClassRecord[] {
  if (!Object.hasOwn(manifest, "elementClasses")) return [];
  const entries = readAll(
    report,
    array(manifest.elementClasses, "manifest.elementClasses"),
    (raw, index) =>
      readTogether<ElementClassRecord>((attempt, tell) => {
        const loc = `manifest.elementClasses[${index}]`;
        const entry = exact(raw, ["material", "status"], ["class"], loc, undefined, tell);
        const material = attempt(() => text(entry.material, `${loc}.material`));
        const status = FACT_STATUSES.find((status) => status === entry.status);
        if (!status)
          tell("MALFORMED_SOURCE", `${loc}.status`, "expected proposed, confirmed or sealed");
        if (!Object.hasOwn(entry, "class")) {
          if (status && status !== "proposed")
            tell("MALFORMED_SOURCE", `${loc}.class`, `a ${status} material needs a class`);
          return { material, status };
        }
        const sorted = isElementClass(entry.class) ? entry.class : undefined;
        if (!sorted) tell("MALFORMED_SOURCE", `${loc}.class`, "expected an element class");
        return { material, status, ...(sorted && { class: sorted }) };
      }),
  );
  const seen = new Set<string>();
  entries.forEach(({ material }, index) => {
    const loc = `manifest.elementClasses[${index}]`;
    if (seen.has(material)) report("DUPLICATE_IDENTITY", loc, "duplicate material");
    else if (index && compareText(material, entries[index - 1]!.material) < 0)
      report("MALFORMED_SOURCE", loc, "not sorted");
    seen.add(material);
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
