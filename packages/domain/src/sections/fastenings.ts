import { z } from "zod";
import { declare } from "../events/declaration.js";
import type { WorldSection } from "../section.js";
import { validateOwnedPart } from "../state-checks.js";

const name = z.string().min(1);
const facts = z
  .strictObject({
    forceEvents: z.record(name, name).readonly().optional(),
    latches: z.record(name, z.enum(["fastened", "open", "broken"])).readonly(),
    bars: z
      .array(z.strictObject({ objectId: name, targetId: name, spaceId: name }).readonly())
      .refine(
        (items) =>
          new Set(items.flatMap((b) => [b.objectId, b.targetId])).size === 2 * items.length,
      )
      .readonly()
      .optional(),
    braces: z
      .array(
        z
          .strictObject({
            objectId: name,
            spaceId: name,
            exit: name,
            support: z
              .strictObject({
                spanMm: z.number().int().positive(),
                bears: z.number().int().positive(),
              })
              .optional(),
          })
          .readonly(),
      )
      .refine((items) => new Set(items.map((item) => item.objectId)).size === items.length)
      .readonly(),
  })
  .readonly();

declare module "../section.js" {
  interface WorldSections {
    fastenings: {
      state: "fastenings";
      command: "fastenings";
      events: {
        readonly type: "fastenings.opened";
        readonly payload: { readonly ids: readonly string[] };
      };
    };
  }
}
declare module "../world.js" {
  interface WorldState {
    readonly fastenings?: z.infer<typeof facts>;
  }
}
export const fasteningsSection: WorldSection<"fastenings"> = {
  id: "fastenings",
  events: { "fastenings.opened": declare(1, null, null, null) },
  reduce(state, event, advanced) {
    const before = state.fastenings ?? { braces: [], latches: {} };
    const opened = Object.fromEntries(event.payload.ids.map((id) => [id, "open" as const]));
    return { ...advanced, fastenings: { ...before, latches: { ...before.latches, ...opened } } };
  },
  state: { fastenings: { check: (state) => validateOwnedPart(state.fastenings, facts.parse) } },
};
