import type { LearnedCognition } from "@clockgrove/domain";
import { drawNamedRandomStream, initializeNamedRandomStreams } from "../src/index.js";
import { lifecycleStreams, lifeWorld, SURE_SPEC } from "./lifecycle.scenario.js";

const day = 86_400_000;

/** A test-only town. Sample generation consumes no draws from the residents' runtime streams. */
export async function town(size: number, seed: string, dryDays = 1) {
  const installation = { version: 1, seed } as const;
  let draws = initializeNamedRandomStreams(installation, ["population"]);
  const draw = (range: number) => {
    const next = drawNamedRandomStream(draws, "population");
    draws = next.randomState;
    return Number(BigInt.asUintN(32, next.draw.rawValue) % BigInt(range));
  };
  const actors = Array.from(
    { length: size },
    (_, index) => [`resident-${String(index).padStart(5, "0")}`, null] as const,
  );
  const world = await lifeWorld(
    {
      ...SURE_SPEC,
      dayLengthMs: day,
      segments: [[day * dryDays, 0, "dry"]],
      intervalMs: day * dryDays,
      actors,
      initial: actors.map(() => ({
        hunger: draw(5000),
        thirst: draw(5000),
        health: 10000,
        wetness: 0,
      })),
      founderHousehold: Object.fromEntries(actors.map(([id]) => [id, `home-${id}`])),
      founderBornAt: Object.fromEntries(actors.map(([id]) => [id, -draw(40 * 365) * day])),
      lifecycle: {
        ...SURE_SPEC.lifecycle,
        stages: [
          ["young", 0],
          ["adult", 18 * 365 * day],
        ],
        lifespanMs: 80 * 365 * day,
        conceptionIntervalMs: 365 * day,
        maxPopulation: 12_800,
      },
    },
    initializeNamedRandomStreams(installation, lifecycleStreams),
  );
  const residents = world.state.entities;
  const learnedCognition: LearnedCognition = {
    schemaVersion: 1,
    source: "learned",
    entries: residents.map(({ objectId }, index) => ({
      ref: `learned:episode:${objectId}`,
      kind: "memory",
      actorId: objectId,
      targetObjectId: residents[(index + 1) % size]!.objectId,
      value: draw(10001),
      effectiveAt: world.state.simulationTime,
    })),
  };
  learnedCognition.entries.forEach((entry) => Object.freeze(entry));
  Object.freeze(learnedCognition.entries);
  Object.freeze(learnedCognition);
  return { ...world, template: { ...world.template, learnedCognition } };
}
