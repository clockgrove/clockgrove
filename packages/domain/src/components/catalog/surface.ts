import type { AmountsPolicy } from "../../amounts.js";
import {
  MATERIAL_CLASSES,
  type MaterialClass,
  materialRules,
  type SurfaceNumbers,
} from "../../matter.js";
import type { PhysicsState } from "./index.js";

// package-export
export const MATERIAL_CLASS_NAMES = Object.freeze([
  "generic",
  "ice",
  "rubber",
  "wood",
  "metal",
  "stone",
  "glass",
  "fabric",
  "soil",
  "plastic",
] as const satisfies readonly MaterialClass[]);

/** A surface that declares nothing and names no class gets this one. */
// package-export
export const DEFAULT_MATERIAL_CLASS = "generic" satisfies MaterialClass;

// package-export
export function isMaterialClass(value: string): value is MaterialClass {
  return Object.hasOwn(MATERIAL_CLASSES, value);
}

/**
 * Declared numbers win, then a declared surface class, then the material table.
 */
// package-export
export function physicsSurface(
  state: PhysicsState,
  amounts?: AmountsPolicy,
): SurfaceNumbers & { readonly materialClass?: MaterialClass } {
  const surface = state.surface;
  if (typeof surface === "object") {
    return { frictionMilli: surface.frictionMilli, restitutionMilli: surface.restitutionMilli };
  }
  const materialClass =
    surface ?? (isMaterialClass(state.material) ? state.material : DEFAULT_MATERIAL_CLASS);
  const { frictionMilli, restitutionMilli } = materialRules(surface ?? state.material, amounts);
  return { frictionMilli, restitutionMilli, materialClass };
}

/** The scene wire shape of a physics component: resolved surface as plain numbers, no `surface`. */
// package-export
export function livingPhysics(
  state: PhysicsState,
  amounts?: AmountsPolicy,
): {
  readonly movable: boolean;
  readonly mass: number;
  readonly material: string;
  readonly shape: PhysicsState["shape"];
  readonly breakable: boolean;
  readonly friction: number;
  readonly restitution: number;
} {
  const { frictionMilli, restitutionMilli } = physicsSurface(state, amounts);
  return {
    movable: state.movable,
    mass: state.mass,
    material: state.material,
    shape: state.shape,
    breakable: state.breakable,
    friction: frictionMilli / 1000,
    restitution: restitutionMilli / 1000,
  };
}
