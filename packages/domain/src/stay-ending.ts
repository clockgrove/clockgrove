// package-export: *
import { z } from "zod";

const id = z.string().min(1).max(512);
const ids = z.array(id).min(1).optional();

export const stayEndingSchema = z
  .strictObject({ by: id.optional(), things: ids, spaces: ids, plots: ids })
  .readonly();

/** How a stay ended for good: the persona who removed them, if another did, and what became nobody's. */
export type StayEnding = z.infer<typeof stayEndingSchema>;

export const stayEndedSchema = z.strictObject({
  principalId: id,
  personaId: id,
  forGood: stayEndingSchema,
  /** Another place's record of the departure: whoever is back in play there already is spared. */
  elsewhere: z.literal(true).optional(),
});
