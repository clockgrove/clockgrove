import {
  DEFAULT_MATERIAL_CLASS,
  isMaterialClass,
  MATERIAL_CLASS_NAMES,
  type MaterialClass,
} from "@clockgrove/domain";
import { fail } from "./errors.js";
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
export function parseMaterialClasses(manifest: Record<string, unknown>): MaterialClassRecord[] {
  if (!Object.hasOwn(manifest, "materialClasses")) return [];
  const entries = array(manifest.materialClasses, "manifest.materialClasses").map(
    (raw, index): MaterialClassRecord => {
      const loc = `manifest.materialClasses[${index}]`;
      const entry = exact(raw, ["material", "class", "classified"], [], loc);
      const material = text(entry.material, `${loc}.material`);
      if (material.length > 512 || isMaterialClass(material))
        fail("MALFORMED_SOURCE", `${loc}.material`, "expected a free-text physics material");
      if (typeof entry.class !== "string" || !isMaterialClass(entry.class))
        fail("MALFORMED_SOURCE", `${loc}.class`, "expected a material class");
      if (typeof entry.classified !== "boolean")
        fail("MALFORMED_SOURCE", `${loc}.classified`, "expected a boolean");
      return { material, class: entry.class as MaterialClass, classified: entry.classified };
    },
  );
  entries.forEach((entry, index) => {
    const order = index === 0 ? 1 : compareText(entry.material, entries[index - 1]!.material);
    if (order === 0)
      fail("DUPLICATE_IDENTITY", `manifest.materialClasses[${index}]`, "duplicate material");
    if (order < 0)
      fail("MALFORMED_SOURCE", `manifest.materialClasses[${index}].material`, "not sorted");
  });
  return entries;
}

type Classes = ReadonlyMap<string, MaterialClass>;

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

const classesOf = (record: readonly MaterialClassRecord[]): Classes =>
  new Map(record.filter((entry) => entry.classified).map((entry) => [entry.material, entry.class]));

/**
 * Fills `surface` from each classified entry into trait and archetype documents (as validated or as
 * decoded from installed resource bytes); documents without a match are returned as they are.
 */
export function applyMaterialClasses<T extends { readonly components: Record<string, unknown> }>(
  documents: readonly T[],
  record: readonly MaterialClassRecord[],
): T[] {
  const classes = classesOf(record);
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
): unknown[] {
  const classes = classesOf(record);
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

/** Each material's last outcome per decision port, so the same port never decides it twice. */
const decided = new WeakMap<MaterialDecisionPort, Map<string, MaterialClassRecord>>();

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
    const reused = known.get(material) ?? (port && decided.get(port)?.get(material));
    if (reused) {
      result.push({ ...reused });
      continue;
    }
    let chosen: MaterialClass | undefined;
    let asked = false;
    if (port && calls < port.budget) {
      asked = true;
      calls += 1;
      try {
        const decision = await port.decide({ material, classes: MATERIAL_CLASS_NAMES });
        if (decision.kind === "chosen" && isMaterialClass(decision.label)) chosen = decision.label;
      } catch {
        chosen = undefined;
      }
    }
    const entry: MaterialClassRecord =
      chosen === undefined
        ? { material, class: DEFAULT_MATERIAL_CLASS, classified: false }
        : { material, class: chosen, classified: true };
    if (port && asked) {
      if (!decided.has(port)) decided.set(port, new Map());
      decided.get(port)!.set(material, entry);
    }
    result.push(entry);
  }
  return result;
}
