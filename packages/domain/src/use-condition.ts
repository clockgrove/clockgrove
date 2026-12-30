// package-export: *

import { z } from "zod";

const condition = z.strictObject({
  mark: z.literal([1, 2, 3]).optional(),
  damageEventId: z
    .string()
    .min(1)
    .refine((id) => id.trim() === id)
    .optional(),
  broken: z.literal(true).optional(),
  opened: z.literal(true).optional(),
  consumed: z.literal(true).optional(),
  /** The lead this body is on, held by whoever holds that thing. */
  lead: z.string().min(1).optional(),
  /** Its wound is bound; a deeper one undoes it. */
  bound: z.literal(true).optional(),
});
type Condition = z.infer<typeof condition>;
const possible = ({ mark, broken, opened, consumed, lead, bound, damageEventId }: Condition) =>
  Boolean(
    (!bound || mark) &&
      (mark || broken || ((opened || consumed || lead) && damageEventId === undefined)),
  );

/** What use has done to a thing or a body. */
export const useConditionSchema = condition
  .extend({
    /** What it was before it broke where it stands, to put it back so; absent, nothing marked it. */
    was: condition.refine(possible).readonly().optional(),
  })
  .refine((value) => possible(value) && (!value.was || !!value.broken))
  .readonly();

export type UseCondition = z.infer<typeof useConditionSchema>;
