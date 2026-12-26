import { z } from "zod";
import { DomainValidationError } from "../actor-process.js";
import { decimal, object } from "../decode.js";
import {
  ELEMENT_CLASSES,
  type ElementChange,
  type Elements,
  FACT_HEATS,
  FACT_POURABLES,
  FACT_WETNESS,
  type WorldElements,
} from "../elements.js";
import { declare } from "../events/declaration.js";
import type { WorldSection } from "../section.js";
import { validateOwnedPart } from "../state-checks.js";

declare module "../section.js" {
  interface WorldSections {
    elements: {
      state: "elements";
      events: {
        readonly type: "elements.changed";
        readonly payload: Elements & { readonly changes: readonly ElementChange[] };
      };
    };
  }
}
declare module "../world.js" {
  interface WorldState {
    readonly elements?: WorldElements;
  }
}

const id = z.string().min(1);
const amount = z.int().positive();
const schema = z.strictObject({
  integratedAt: z.bigint().nonnegative(),
  intervalMs: z.bigint().positive(),
  fire: z.boolean(),
  covered: z.array(id),
  water: z.array(z.tuple([id, id])),
  fuels: z.array(
    z.strictObject({
      id,
      material: z.enum(ELEMENT_CLASSES.map((entry) => entry.name)).optional(),
      capacity: amount.optional(),
      sealed: z.array(z.enum(["heat", "wetness", "contents"])),
      declared: z.boolean(),
      unburnable: z.boolean(),
    }),
  ),
  things: z.record(
    id,
    z.strictObject({
      wetness: z.enum(FACT_WETNESS),
      heat: z.enum(FACT_HEATS),
      burnt: z.int().nonnegative().optional(),
      by: id.optional(),
      was: z.enum(FACT_HEATS).optional(),
      ash: z.literal(true).optional(),
      holds: z.enum(FACT_POURABLES).optional(),
      amount: amount.optional(),
    }),
  ),
  spilled: z.array(z.strictObject({ spaceId: id, substance: z.enum(FACT_POURABLES), amount })),
});
function validate(value: WorldElements) {
  if (!schema.safeParse(value).success)
    throw new DomainValidationError("state.elements", "invalid material state");
  const seen = new Set<string>();
  for (const fuel of value.fuels) {
    const thing = value.things[fuel.id];
    if (
      !thing ||
      seen.has(fuel.id) ||
      (thing.heat === "burning" && (!value.fire || thing.ash)) ||
      (thing.ash && thing.heat !== "charred") ||
      (thing.holds === undefined) !== (thing.amount === undefined) ||
      (thing.amount ?? 0) > (fuel.capacity ?? 0)
    )
      throw new DomainValidationError("state.elements.things", "invalid fuel or contents");
    seen.add(fuel.id);
  }
  if (seen.size !== Object.keys(value.things).length)
    throw new DomainValidationError("state.elements.things", "unexpected thing");
  const spills = new Set(value.spilled.map((s) => JSON.stringify([s.spaceId, s.substance])));
  if (spills.size !== value.spilled.length)
    throw new DomainValidationError("state.elements.spilled", "duplicate spill");
}

export const elementsSection: WorldSection<"elements"> = {
  id: "elements",
  state: {
    elements: {
      check(state) {
        validateOwnedPart(state.elements!, validate);
        // One place of a world may hold no fuel or water now, and still take in what comes to it.
        const { fuels, water } = state.elements!;
        if (
          state.place === undefined &&
          !fuels.length &&
          !water.some(([, depth]) => depth === "deep" || depth === "shallow")
        )
          throw new DomainValidationError("state.elements", "invalid material state");
        if (state.elements!.integratedAt > state.simulationTime)
          throw new DomainValidationError("state.elements.integratedAt", "in the future");
      },
      decode(input, path) {
        const record = object(
          input,
          ["integratedAt", "intervalMs", "fire", "covered", "water", "fuels", "things", "spilled"],
          path,
        );
        return {
          ...record,
          integratedAt: decimal(record.integratedAt, path + ".integratedAt"),
          intervalMs: decimal(record.intervalMs, path + ".intervalMs"),
        } as WorldElements;
      },
    },
  },
  events: { "elements.changed": declare(1, null, null, null) },
  reduce(state, event, advanced) {
    const before = state.elements;
    if (!before || event.simulationTime !== before.integratedAt + before.intervalMs)
      throw new DomainValidationError("event.simulationTime", "expected a new exposure");
    const { things, spilled } = event.payload;
    return {
      ...advanced,
      elements: { ...before, things, spilled, integratedAt: event.simulationTime },
    };
  },
};
