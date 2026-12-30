import {
  type AmountsPolicy,
  DEFAULT_MATERIAL_CLASS,
  hasMaterial,
  isMaterialClass,
  MATERIAL_CLASS_NAMES,
  type MaterialClass,
  materialSurface,
  type SurfaceNumbers,
} from "@clockgrove/domain";
import { fail, type Report, readAll, readTogether } from "./errors.js";
import type {
  MaterialClassRecord,
  MaterialDecisionPort,
  TraitDefinitionDocument,
} from "./manifest/types.js";
import { array, compareText, exact, isRecord, text } from "./validation/shape.js";

const PHYSICS = "clockgrove.physics";

/** The physics state of a trait or archetype document, if it declares one. */
function physicsOf(document: TraitDefinitionDocument): Record<string, unknown> | undefined {
  const component = document.components[PHYSICS];
  return isRecord(component) && isRecord(component.state) ? component.state : undefined;
}

/** `manifest.materialClasses`: one entry per free-text material, sorted by material. */
export function parseMaterialClasses(
  manifest: Record<string, unknown>,
  report: Report,
): MaterialClassRecord[] {
  if (!Object.hasOwn(manifest, "materialClasses")) return [];
  const entries = readAll(
    report,
    array(manifest.materialClasses, "manifest.materialClasses"),
    (raw, index) =>
      readTogether<MaterialClassRecord>((attempt, tell) => {
        const loc = `manifest.materialClasses[${index}]`;
        const entry = exact(raw, ["material", "class", "classified"], [], loc, undefined, tell);
        const material = attempt(() => text(entry.material, `${loc}.material`));
        if (material !== undefined && (material.length > 512 || isMaterialClass(material)))
          tell("MALFORMED_SOURCE", `${loc}.material`, "expected a free-text physics material");
        if (typeof entry.class !== "string" || !isMaterialClass(entry.class))
          tell("MALFORMED_SOURCE", `${loc}.class`, "expected a material class");
        if (typeof entry.classified !== "boolean")
          tell("MALFORMED_SOURCE", `${loc}.classified`, "expected a boolean");
        return {
          material,
          class: entry.class as MaterialClass,
          classified: entry.classified as boolean,
        };
      }),
  );
  const seen = new Set<string>();
  entries.forEach(({ material }, index) => {
    const loc = `manifest.materialClasses[${index}]`;
    if (seen.has(material)) report("DUPLICATE_IDENTITY", loc, "duplicate material");
    else if (index && compareText(material, entries[index - 1]!.material) < 0)
      report("MALFORMED_SOURCE", loc + ".material", "not sorted");
    seen.add(material);
  });
  return entries;
}

type Classes = ReadonlyMap<string, MaterialClass | SurfaceNumbers>;

/** The physics state with `surface` filled from `classes`, or the same state when none applies. */
function classed(state: Record<string, unknown>, classes: Classes): Record<string, unknown> {
  const surface =
    !Object.hasOwn(state, "surface") && typeof state.material === "string"
      ? classes.get(state.material)
      : undefined;
  return surface === undefined ? state : { ...state, surface };
}

/** A physics component or actor override record with its state classed. */
function classedComponent(component: unknown, classes: Classes): unknown {
  if (!isRecord(component) || !isRecord(component.state)) return component;
  const state = classed(component.state, classes);
  return state === component.state ? component : { ...component, state };
}

function classesOf(record: readonly MaterialClassRecord[], amounts?: AmountsPolicy): Classes {
  const result = new Map<string, MaterialClass | SurfaceNumbers>(
    record
      .filter((entry) => entry.classified && !hasMaterial(entry.material))
      .map((entry) => [entry.material, entry.class]),
  );
  for (const { id } of amounts?.materials ?? []) result.set(id, materialSurface(id, amounts)!);
  return result;
}

/**
 * Fills `surface` from each classified entry into trait and archetype documents (as validated or as
 * decoded from installed resource bytes); documents without a match are returned as they are.
 */
export function applyMaterialClasses<T extends { readonly components: Record<string, unknown> }>(
  documents: readonly T[],
  record: readonly MaterialClassRecord[],
  amounts?: AmountsPolicy,
): T[] {
  const classes = classesOf(record, amounts);
  return documents.map((document) => {
    const component = document.components[PHYSICS];
    const next = classedComponent(component, classes);
    return next === component
      ? document
      : { ...document, components: { ...document.components, [PHYSICS]: next } };
  });
}

/** Fills `surface` from each classified entry into an actor's physics overrides. */
export function applyMaterialOverrides(
  overrides: readonly unknown[],
  record: readonly MaterialClassRecord[],
  amounts?: AmountsPolicy,
): unknown[] {
  const classes = classesOf(record, amounts);
  return overrides.map((override) =>
    isRecord(override) && override.type === PHYSICS
      ? classedComponent(override, classes)
      : override,
  );
}

/**
 * Distinct, sorted materials no declared surface or exact class name already settles, from trait
 * and archetype documents and actors' physics overrides.
 */
export function freeTextMaterials(
  documents: readonly TraitDefinitionDocument[],
  overrides: readonly unknown[] = [],
): string[] {
  const materials = new Set<string>();
  const states = [
    ...documents.map(physicsOf),
    ...overrides.map((override) =>
      isRecord(override) && override.type === PHYSICS && isRecord(override.state)
        ? override.state
        : undefined,
    ),
  ];
  for (const state of states) {
    if (
      state &&
      !Object.hasOwn(state, "surface") &&
      typeof state.material === "string" &&
      !isMaterialClass(state.material)
    )
      materials.add(state.material);
  }
  return [...materials].sort(compareText);
}

/**
 * Each material's outcome per decision port, held as a promise from the moment it is first asked
 * for, so the same port never decides a material twice, even for builds running at once. A default
 * given because the budget was spent is an outcome too: a rebuild with the port reuses it.
 */
const decided = new WeakMap<MaterialDecisionPort, Map<string, Promise<MaterialClassRecord>>>();

const fallback = (material: string): MaterialClassRecord => ({
  material,
  class: DEFAULT_MATERIAL_CLASS,
  classified: false,
});

/** One decision call; anything but a class from the list, or a failed call, is the default. */
async function decideOne(
  port: MaterialDecisionPort,
  material: string,
): Promise<MaterialClassRecord> {
  try {
    const decision = await port.decide({ material, classes: MATERIAL_CLASS_NAMES });
    if (decision.kind === "chosen" && isMaterialClass(decision.label))
      return { material, class: decision.label, classified: true };
  } catch {
    // A failed call leaves the default class.
  }
  return fallback(material);
}

/**
 * One decision call per material neither the record nor an earlier build with the same port holds,
 * while the budget lasts. Anything but a class from the list leaves the default class, recorded as
 * not classified; a recorded entry, classified or not, is reused as it is.
 */
export async function classifyMaterials(
  materials: readonly string[],
  record: readonly MaterialClassRecord[],
  port: MaterialDecisionPort | undefined,
): Promise<MaterialClassRecord[]> {
  const known = new Map(record.map((entry) => [entry.material, entry]));
  if (port && !(Number.isSafeInteger(port.budget) && port.budget >= 0))
    fail("MALFORMED_SOURCE", "ports.materialDecision.budget", "expected a nonnegative integer");
  let calls = 0;
  const result: MaterialClassRecord[] = [];
  for (const material of materials) {
    const recorded = known.get(material);
    if (recorded || !port) {
      result.push(recorded ? { ...recorded } : fallback(material));
      continue;
    }
    let outcomes = decided.get(port);
    if (!outcomes) decided.set(port, (outcomes = new Map()));
    let outcome = outcomes.get(material);
    if (!outcome) {
      if (calls < port.budget) {
        calls += 1;
        outcome = decideOne(port, material);
      } else outcome = Promise.resolve(fallback(material));
      outcomes.set(material, outcome);
    }
    result.push({ ...(await outcome) });
  }
  return result;
}
