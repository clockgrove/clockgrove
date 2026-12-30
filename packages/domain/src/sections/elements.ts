import { z } from "zod";
import { DomainValidationError } from "../actor-process.js";
import { decimal, object } from "../decode.js";
import {
  ELEMENT_CLASSES,
  type ElementChange,
  type Elements,
  FACT_HEATS,
  FACT_WETNESS,
  type MaterialExposure,
  needsMaterials,
  type ThingElements,
  type WorldElements,
  withWaterBodies,
} from "../elements.js";
import { entitiesInside, findEntity, withEntities } from "../entity-list.js";
import { declare } from "../events/declaration.js";
import { pourRules, poursSchema } from "../matter.js";
import { waterSensitiveLight } from "../people.js";
import type { WorldSection } from "../section.js";
import { validateOwnedPart } from "../state-checks.js";
import type { WorldEntity, WorldState } from "../world.js";

declare module "../section.js" {
  interface WorldSections {
    elements: {
      state: "elements";
      events: {
        readonly type: "elements.changed";
        readonly payload: Elements & {
          readonly refusal?: string;
          readonly levels?: readonly number[];
          readonly exposures?: readonly MaterialExposure[];
          readonly changes: readonly ElementChange[];
        };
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
  pours: poursSchema.optional(),
  ties: z.array(z.strictObject({ id, objectId: id, to: id, fastened: z.boolean() })).optional(),
  masses: z.array(z.tuple([id, z.int().nonnegative()])).optional(),
  waters: z
    .array(
      z
        .strictObject({
          spaceId: id,
          levels: z.array(id).min(2),
          level: z.int().nonnegative(),
          deepAt: amount,
          every: amount,
          phase: z.int().nonnegative(),
          driver: z.union([
            z.enum(["rise", "fall", "rain"]),
            z.strictObject({ fasteningId: id, fastened: z.boolean() }),
          ]),
          closes: z.array(z.strictObject({ exit: id, above: z.int().nonnegative() })).optional(),
        })
        .refine(
          (b) =>
            b.level < b.levels.length &&
            b.deepAt < b.levels.length &&
            b.phase < b.every &&
            b.closes?.every((c) => c.above < b.levels.length - 1) !== false,
        ),
    )
    .min(1)
    .optional(),
  integratedAt: z.bigint().nonnegative(),
  intervalMs: z.bigint().positive(),
  fire: z.boolean(),
  fixedSkies: z.array(z.tuple([id, z.enum(["rain", "sun"])])).optional(),
  covered: z.array(id),
  water: z.array(z.tuple([id, id])),
  fuels: z.array(
    z.strictObject({
      id,
      placedBy: id.optional(),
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
      holds: id.optional(),
      amount: amount.optional(),
    }),
  ),
  spilled: z.array(z.strictObject({ spaceId: id, substance: id, amount })),
});
function validate(value: WorldElements) {
  if (!schema.safeParse(value).success)
    throw new DomainValidationError("state.elements", "invalid material state");
  if (value.waters) {
    const expected = withWaterBodies(value, value.waters).water;
    if (
      new Set(value.waters.map((b) => b.spaceId)).size !== value.waters.length ||
      expected.length !== value.water.length ||
      expected.some(
        ([space, depth], i) => value.water[i]?.[0] !== space || value.water[i]?.[1] !== depth,
      )
    )
      throw new DomainValidationError("state.elements.waters", "inconsistent water");
  }
  const pours = pourRules(value);
  const seen = new Set<string>();
  for (const fuel of value.fuels) {
    const thing = value.things[fuel.id];
    if (
      !thing ||
      seen.has(fuel.id) ||
      (thing.heat === "burning" && (!value.fire || thing.ash)) ||
      (thing.ash && thing.heat !== "charred") ||
      (thing.holds !== undefined && !Object.hasOwn(pours, thing.holds)) ||
      (thing.holds === undefined) !== (thing.amount === undefined) ||
      (thing.amount ?? 0) > (fuel.capacity ?? 0)
    )
      throw new DomainValidationError("state.elements.things", "invalid fuel or contents");
    seen.add(fuel.id);
  }
  if (seen.size !== Object.keys(value.things).length)
    throw new DomainValidationError("state.elements.things", "unexpected thing");
  if (value.spilled.some(({ substance }) => !Object.hasOwn(pours, substance)))
    throw new DomainValidationError("state.elements.spilled", "unknown substance");
  const spills = new Set(value.spilled.map((s) => JSON.stringify([s.spaceId, s.substance])));
  if (spills.size !== value.spilled.length)
    throw new DomainValidationError("state.elements.spilled", "duplicate spill");
}

const READING = Object.keys(schema.shape.things.valueType.shape) as (keyof ThingElements)[];
const sameReading = (was: ThingElements, now: ThingElements) =>
  READING.every((name) => was[name] === now[name]);

/** Apply simultaneous losses against the same containment tree, even for nested fires. */
function burnAway(state: WorldState, changes: readonly ElementChange[]) {
  const { entities } = state;
  const updates = new Map<string, WorldEntity>();
  for (const change of changes) {
    if (change.kind !== "burned" && change.kind !== "put-out") continue;
    const id = change.objectId;
    const fuel = findEntity(entities, id);
    if (!fuel || (change.kind === "put-out" && !waterSensitiveLight(fuel))) continue;
    const { burning: _, light: _light, ...ash } = updates.get(id) ?? fuel;
    updates.set(id, ash);
    if (change.kind === "put-out") continue;
    let root = fuel;
    while (root.containment?.containerId)
      root = findEntity(entities, root.containment.containerId)!;
    for (const childId of entitiesInside(entities, id)) {
      const child = updates.get(childId) ?? findEntity(entities, childId)!;
      const { containerId, ...containment } = child.containment!;
      updates.set(childId, { ...child, containment, spaceId: root.spaceId, pose: root.pose });
    }
  }
  return updates.size ? withEntities(entities, updates) : entities;
}

export const elementsSection: WorldSection<"elements"> = {
  id: "elements",
  state: {
    elements: {
      check(state) {
        validateOwnedPart(state.elements!, validate);
        if (!needsMaterials(state, state.elements!))
          throw new DomainValidationError("state.elements", "invalid material state");
        if (state.elements!.integratedAt > state.simulationTime)
          throw new DomainValidationError("state.elements.integratedAt", "in the future");
      },
      decode(input, path) {
        const record = object(
          input,
          ["integratedAt", "intervalMs", "fire", "covered", "water", "fuels", "things", "spilled"],
          path,
          ["waters", "masses", "ties", "fixedSkies", "pours"],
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
    const { things, spilled, levels } = event.payload;
    if (
      (levels !== undefined && !Array.isArray(levels)) ||
      levels?.length !== before.waters?.length
    )
      throw new DomainValidationError("event.levels", "expected one reading per water body");
    // A reading the exposure left alone stays the very one it was, so its row is not written again.
    const kept = Object.fromEntries(
      Object.entries(things).map(([id, now]) => {
        const was = before.things[id];
        return [id, was && sameReading(was, now) ? was : now];
      }),
    );
    const next = { ...before, things: kept, spilled, integratedAt: event.simulationTime };
    return {
      ...advanced,
      entities: burnAway(advanced, event.payload.changes),
      elements: before.waters
        ? withWaterBodies(
            next,
            before.waters.map((body, i) => {
              const phase = (body.phase + 1) % body.every;
              const level = levels![i]!;
              if (
                !Number.isSafeInteger(level) ||
                level < 0 ||
                level >= body.levels.length ||
                Math.abs(level - body.level) > (phase === 0 ? 1 : 0)
              )
                throw new DomainValidationError("event.levels", "invalid water step");
              return { ...body, phase, level };
            }),
          )
        : next,
    };
  },
};
