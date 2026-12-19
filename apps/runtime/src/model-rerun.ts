import { decodeBrowserScope } from "@clockgrove/contracts";
import { z } from "@clockgrove/model-gateway";
import { assertIdLengths } from "./inspector.js";

const id = z
  .string()
  .min(1)
  .refine((value) => !value.includes("\0"));
const scoped = z.strictObject({
  version: z.literal(1),
  tenantId: id,
  worldId: id,
  timelineId: id,
  spaceId: id,
});

const rerun = scoped.extend({
  feature: z.enum(["talk", "decision"]),
  callId: id,
  count: z.number().int().min(1).max(20), // Issue 1547
  alias: id.optional(),
  pack: z.unknown().optional(),
  system: z
    .string()
    .refine((value) => !value.includes("\0"))
    .optional(),
});
const budget = scoped.extend({ limitMicrousd: z.number().int().nonnegative() });

export function decodeModelRerun(value: unknown) {
  const {
    version: _version,
    tenantId,
    worldId,
    timelineId,
    spaceId,
    ...input
  } = rerun
    .refine(
      ({ pack: _pack, ...fields }) =>
        new TextEncoder().encode(JSON.stringify(fields)).byteLength <= 64 * 1024,
      "non-pack fields exceed the counterfactual inspector limit",
    )
    .parse(value);
  const scope = decodeBrowserScope({ tenantId, worldId, timelineId, spaceId });
  assertIdLengths([...Object.values(scope), input.callId, ...(input.alias ? [input.alias] : [])]);
  return { scope, ...input };
}

export function decodeRerunBudget(value: unknown) {
  const { version: _version, limitMicrousd, ...ids } = budget.parse(value);
  const scope = decodeBrowserScope(ids);
  assertIdLengths(Object.values(scope));
  return { scope, limitMicrousd };
}

export type ModelRerun = ReturnType<typeof decodeModelRerun>;
export type RerunBudget = ReturnType<typeof decodeRerunBudget>;
