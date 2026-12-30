// package-export: *

import { z } from "zod";
import type { WorldState } from "./world.js";

export const FACT_WETNESS = ["dry", "damp", "soaked"] as const;
export const FACT_HEATS = ["frozen", "cold", "warm", "hot", "burning", "charred"] as const;
export const FACT_POURABLES = ["water", "oil", "grain"] as const;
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

export type Wetness = (typeof FACT_WETNESS)[number];
export type Heat = (typeof FACT_HEATS)[number];
export type Pourable = (typeof FACT_POURABLES)[number];

export interface ThingElements {
  readonly wetness: Wetness;
  readonly heat: Heat;
  /** Intervals it has burned, while it burns. */
  readonly burnt?: number;
  /** Who set it burning: the responsible visitor; none for a fire the author set. */
  readonly by?: string;
  /** How hot it was before it caught, for putting it back. */
  readonly was?: Heat;
  /** It burned away; what is left is ash. */
  readonly ash?: true;
  /** A holder's contents, when it holds any. */
  readonly holds?: Pourable;
  readonly amount?: number;
}

export interface Elements {
  /** Each tracked thing by pack id. */
  readonly things: Readonly<Record<string, ThingElements>>;
  /** What was spilled and lies or soaked in, one entry per place and substance. */
  readonly spilled: readonly {
    readonly spaceId: string;
    readonly substance: Pourable;
    readonly amount: number;
  }[];
}

/** One thing that appeared, moved or left, recorded on the turn that caused it. */
export type MaterialExposure = {
  readonly objectId: string;
  readonly dried?: boolean;
  readonly temperature?: "warmed" | "cooled" | "froze";
};

export type ElementChange =
  | { readonly kind: "caught"; readonly objectId: string }
  | { readonly kind: "put-out"; readonly objectId: string; readonly by: "water" | "rain" }
  | {
      readonly kind: "burned";
      /** Private link from a living support to the resulting falls. */
      readonly cause?: string;
      readonly setter?: string;
      readonly objectId: string;
      /** The ash left, and the rest that left as smoke and heat, when its mass is known. */
      readonly ashGrams?: number;
      readonly goneGrams?: number;
    }
  | {
      readonly kind: "poured";
      readonly from: string;
      readonly into: string;
      readonly substance: Pourable;
      readonly amount: number;
    }
  | {
      readonly kind: "spilled";
      readonly from: string;
      /** A thing's pack id, or "ground". */
      readonly onto: string;
      readonly spaceId: string;
      readonly substance: Pourable;
      readonly amount: number;
      /** A liquid soaks in; grain lies where it fell. */
      readonly soaked: boolean;
    };

export interface WaterBody {
  readonly spaceId: string;
  readonly levels: readonly string[];
  readonly deepAt: number;
  readonly every: number;
  readonly driver:
    | "rise"
    | "fall"
    | "rain"
    | { readonly fasteningId: string; readonly fastened: boolean };
  readonly closes?: readonly { readonly exit: string; readonly above: number }[];
  readonly level: number;
  readonly phase: number;
}

/** Keep static water facts and derive the current depth of each moving body. */
export function withWaterBodies(
  elements: WorldElements,
  waters: readonly WaterBody[],
): WorldElements {
  const water = new Map(elements.water);
  for (const body of waters) {
    if (body.level === 0) water.delete(body.spaceId);
    else water.set(body.spaceId, body.level >= body.deepAt ? "deep" : "shallow");
  }
  return { ...elements, waters, water: [...water] };
}

/** Compiled at genesis and updated on material births, placements and removals. */
export interface WorldElements extends Elements {
  readonly waters?: readonly WaterBody[];
  readonly ties?: readonly {
    readonly id: string;
    readonly objectId: string;
    readonly to: string;
    readonly fastened: boolean;
  }[];
  readonly masses?: readonly (readonly [string, number])[];
  readonly integratedAt: bigint;
  readonly intervalMs: bigint;
  readonly fire: boolean;
  readonly fuels: readonly {
    readonly placedBy?: string;
    readonly id: string;
    readonly material?: ElementClass;
    readonly capacity?: number;
    readonly sealed: readonly ("wetness" | "heat" | "contents")[];
    readonly unburnable: boolean;
    readonly declared: boolean;
  }[];
  readonly fixedSkies?: readonly (readonly [string, "rain" | "sun"])[];
  readonly covered: readonly string[];
  readonly water: readonly (readonly [string, string])[];
}

export function spill(
  spilled: Elements["spilled"][number][],
  spaceId: string,
  substance: Pourable,
  amount: number,
) {
  const index = spilled.findIndex((s) => s.spaceId === spaceId && s.substance === substance);
  if (index < 0) spilled.push({ spaceId, substance, amount });
  else spilled[index] = { ...spilled[index]!, amount: spilled[index]!.amount + amount };
}

/** A break or last use empties the vessel even between exposure deadlines. */
export function spillContents(state: WorldState, id: string, spaceId: string): WorldState {
  const elements = state.elements;
  const reading = elements?.things[id];
  if (!elements || !reading?.holds || !reading.amount) return state;
  const { holds, amount, ...empty } = reading;
  const spilled = [...elements.spilled];
  spill(spilled, spaceId, holds, amount);
  return {
    ...state,
    elements: { ...elements, spilled, things: { ...elements.things, [id]: empty } },
  };
}

/** A place can take incoming material. A spill or an outstanding break outlives its last fuel. */
export function needsMaterials(state: WorldState, elements: WorldElements) {
  return (
    state.place !== undefined ||
    !!elements.waters ||
    !!elements.fuels.length ||
    !!state.breaks?.some((b) => b.material) ||
    !!elements.spilled.length ||
    elements.water.some(([, depth]) => depth === "deep" || depth === "shallow")
  );
}

/** Retire the last reading too. A spill or an outstanding loss still needs its world header. */
export function withoutMaterials(state: WorldState, gone: ReadonlySet<string>): WorldState {
  const { elements, ...rest } = state;
  if (!elements || !elements.fuels.some((f) => gone.has(f.id))) return state;
  const fuels = elements.fuels.filter((f) => !gone.has(f.id));
  if (!needsMaterials(state, { ...elements, fuels })) return rest;
  const things = { ...elements.things };
  for (const id of gone) delete things[id];
  return { ...state, elements: { ...elements, fuels, things } };
}

/** Remember placement without making loose things touch as if still carried. */
export function placedMaterials(
  state: WorldState,
  ids: ReadonlySet<string>,
  placedBy: string,
): WorldState {
  const elements = state.elements;
  if (!elements || !elements.fuels.some((f) => ids.has(f.id))) return state;
  return {
    ...state,
    elements: {
      ...elements,
      fuels: elements.fuels.map((f) => (ids.has(f.id) ? { ...f, placedBy } : f)),
    },
  };
}

/** The resolved contact, including the source of heat at the time, never supplied by the player. */
const operand = z.string().min(1);
const elementFact = z.strictObject({
  kind: z.literal("elements"),
  actor: z.string().startsWith("persona:"),
  act: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("pour"),
      objectId: operand,
      into: operand.exactOptional(),
      spaceId: operand,
    }),
    z.strictObject({
      kind: z.literal("hold"),
      objectId: operand,
      targetId: operand,
      lit: z.boolean(),
    }),
  ]),
});
export type VisitorElementFact = z.infer<typeof elementFact>;
export function parseVisitorElementFact(value: unknown): VisitorElementFact | undefined {
  return elementFact.safeParse(value).data;
}

/** The one possible new flame in a recorded contact. Its resulting heat decides. */
export function heldToHeat(payload: unknown): string | undefined {
  const fact = parseVisitorElementFact((payload as { fact?: unknown } | null)?.fact);
  return fact?.act.kind === "hold" ? fact.act.targetId : undefined;
}
