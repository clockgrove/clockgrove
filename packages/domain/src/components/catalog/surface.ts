import type { PhysicsState } from "./index.js";

// package-export
export interface SurfaceNumbers {
  readonly frictionMilli: number;
  readonly restitutionMilli: number;
}

/**
 * The closed list of material classes, with friction and restitution in integer thousandths.
 * The numbers are a recorded decision of #1759: typical engine values. `generic` (0.5 friction,
 * 0.2 restitution) is the default clients already used.
 */
// package-export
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

// package-export
export type MaterialClass = keyof typeof MATERIAL_CLASSES;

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
 * Declared numbers win, then a declared class, then a `material` that is exactly a class name,
 * then the default class.
 */
// package-export
export function physicsSurface(
  state: PhysicsState,
): SurfaceNumbers & { readonly materialClass?: MaterialClass } {
  const surface = state.surface;
  if (typeof surface === "object") {
    return { frictionMilli: surface.frictionMilli, restitutionMilli: surface.restitutionMilli };
  }
  const materialClass =
    surface ?? (isMaterialClass(state.material) ? state.material : DEFAULT_MATERIAL_CLASS);
  return { ...MATERIAL_CLASSES[materialClass], materialClass };
}

/** The scene wire shape of a physics component: resolved surface as plain numbers, no `surface`. */
// package-export
export function livingPhysics(state: PhysicsState): {
  readonly movable: boolean;
  readonly mass: number;
  readonly material: string;
  readonly shape: PhysicsState["shape"];
  readonly breakable: boolean;
  readonly friction: number;
  readonly restitution: number;
} {
  const { frictionMilli, restitutionMilli } = physicsSurface(state);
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
