// package-export: *

import { z } from "zod";

/** Compare a scalar physical fact. Array positions are decimal keys. */
export const activityConditionSchema = z.strictObject({
  source: z.union([
    z.enum(["world", "actor", "target"]),
    z.strictObject({ objectId: z.string().min(1) }),
  ]),
  path: z.array(z.string().min(1)).min(1),
  op: z.enum(["eq", "ne", "gt", "gte", "lt", "lte"]),
  value: z.union([z.string(), z.number().int(), z.boolean()]),
});
export type ActivityCondition = z.infer<typeof activityConditionSchema>;
