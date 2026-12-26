import type { WorldActs } from "../world/acts.js";
import type { PossessionRules } from "./possession-acts.js";

/** Every family of visitor act by id: each family's file adds its own with `declare module`. */
// biome-ignore lint/suspicious/noEmptyInterface: the families fill it in.
export interface VisitorFamilies {}

export type VisitorFamilyId = keyof VisitorFamilies;

/** By kind of act: the action's own kind, or the command's type without `visitor.`. */
export type ActLengths = Readonly<Record<string, number>>;

/** What a family gives the wiring besides its own public functions. */
export interface VisitorFamily<Id extends VisitorFamilyId> {
  readonly id: Id;
  /** Default milliseconds of world time per act where time moves with play. */
  readonly lengths: ActLengths;
  /** Acts that always take zero time. Packs may override every other default, including zero. */
  readonly timeless?: readonly string[];
  /** The commands of the world itself that belong to the family, which residents use too. */
  readonly world?: WorldActs;
  /** Its rules for acts that move things in or out of a visitor's hands, by kind of act. */
  readonly possessions?: PossessionRules;
}
