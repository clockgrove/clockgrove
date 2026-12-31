// test-tier: 0
// test-seconds: 1
// test-claim: World weather wets, freezes and dries fuel. A hold lights it, time spreads fire and a pour quenches it without spending another interval.

import {
  applyOwnershipConsent,
  createWorldState,
  reduceWorldEvent,
  type WorldState,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import { type ElementWorld, elementRules } from "../src/elements.js";
import { decideVisitorWait, executeWorldKernel, LiveWorld } from "../src/index.js";
import { actOnElements, advanceElements, initialWorldElements } from "../src/world/elements.js";
import { environmentWorld, GOLDEN_SPEC, runChain } from "./environment.scenario.js";

it("world intervals wet, freeze, dry and spread while a hold and a pour act immediately", async () => {
  let world = await environmentWorld({
    ...GOLDEN_SPEC,
    actors: [
      ["rag", null],
      ["stick", null],
      ["jug", null],
      ["lamp", null],
      ["cup", null],
    ],
    phases: [["day", 0, "amber", true]],
    segments: [
      [2000, 10000, "frost", "freezing"],
      [3000, 0, "mild"],
      [19000, 10000, "mild"],
    ],
  });
  const policy = world.template.pack.pack.policy;
  const fact = (subject: string, name: string, value: string | number) => ({
    subject,
    fact: name,
    value,
    status: "confirmed",
  });
  const source = {
    entities: world.state.entities.map(({ objectId }) => ({ id: objectId })),
    elementClasses: [
      { material: "linen", class: "cloth" },
      { material: "pine", class: "wood" },
    ],
    facts: [
      fact("rag", "material", "linen"),
      fact("stick", "material", "pine"),
      fact("jug", "capacity", 3),
      fact("jug", "holds", "water"),
      fact("jug", "amount", 3),
      fact("cup", "capacity", 2),
    ],
  } as const;
  const rules = elementRules({ ...source, fire: true })!;
  const where = new Map(
    world.state.entities.map(
      ({ objectId, spaceId }) => [objectId, { spaceId, holder: "keeper" }] as const,
    ),
  );
  const scene: ElementWorld = {
    actor: "keeper",
    where,
    was: where,
    broken: new Set(),
    pieces: new Map(),
    mass: () => undefined,
    placedBy: () => "keeper",
    spared: () => false,
    upholds: () => false,
  };
  let before = rules.start;
  let integratedAt = 0n;
  const advance = (time: bigint) => {
    world = runChain(world, `weather-${time}`, time).world;
    const step = advanceElements(rules, before, scene, world.state, policy, integratedAt);
    if (step?.ok) {
      integratedAt = time;
      before = step.elements;
    }
    return step;
  };
  expect(advance(999n)).toBeUndefined();
  advance(1000n);
  expect(before.things.rag).toEqual({ wetness: "soaked", heat: "frozen" });
  expect(before.things.stick).toEqual({ wetness: "damp", heat: "frozen" });
  advance(2000n);
  expect(before.things.rag).toEqual({ wetness: "damp", heat: "cold" });
  advance(3000n);
  expect(before.things.rag).toEqual({ wetness: "dry", heat: "warm" });
  const hold = { kind: "hold", objectId: "lamp", targetId: "rag", lit: true } as const;
  const off = actOnElements(elementRules(source)!, before, scene, hold);
  expect(off.ok && off.elements.things.rag?.heat).toBe("hot");
  const lit = actOnElements(rules, before, scene, hold);
  if (!lit.ok) throw new Error(lit.code);
  expect(lit.changes).toEqual([{ kind: "caught", objectId: "rag" }]);
  const fill = actOnElements(rules, lit.elements, scene, {
    kind: "pour",
    objectId: "jug",
    into: "cup",
    spaceId: "zone",
  });
  if (!fill.ok) throw new Error(fill.code);
  expect(fill.changes).toEqual([
    { kind: "poured", from: "jug", into: "cup", substance: "water", amount: 2 },
    {
      kind: "spilled",
      from: "jug",
      onto: "ground",
      spaceId: "zone",
      substance: "water",
      amount: 1,
      soaked: true,
    },
  ]);
  before = fill.elements;
  expect(before.things.rag?.burnt).toBe(0);
  expect(before.things.stick?.heat).toBe("warm");
  expect(advance(4000n)).toMatchObject({ changes: [{ kind: "caught", objectId: "stick" }] });
  expect(before.things.stick).toEqual({
    wetness: "dry",
    heat: "burning",
    was: "warm",
    burnt: 0,
    by: "keeper",
  });
  const out = actOnElements(rules, before, scene, {
    kind: "pour",
    objectId: "cup",
    into: "stick",
    spaceId: "zone",
  });
  if (!out.ok) throw new Error(out.code);
  expect(out.changes.at(-1)).toEqual({ kind: "put-out", objectId: "stick", by: "water" });
  expect(out.elements.things.stick).toEqual({ wetness: "soaked", heat: "charred" });
  expect(out.elements.things.rag?.burnt).toBe(1);
  expect(out.elements.spilled).toEqual([{ spaceId: "zone", substance: "water", amount: 3 }]);
  before = out.elements;
  expect(advance(5000n)).toMatchObject({
    changes: [{ kind: "put-out", objectId: "rag", by: "rain" }],
  });
  expect(before.things.stick).toEqual({ wetness: "soaked", heat: "charred" });
});

function withCloth(base: Awaited<ReturnType<typeof environmentWorld>>, damp = false) {
  const { actor: _, ...rag } = base.state.entities[0]!;
  const elements = initialWorldElements(
    {
      entities: [{ id: "rag" }],
      elementClasses: [{ material: "linen", class: "cloth" }],
      facts: [
        { subject: "rag", fact: "material", value: "linen", status: "confirmed" },
        ...(damp
          ? [
              { subject: "rag", fact: "wetness", value: "damp", status: "confirmed" },
              { subject: "rag", fact: "heat", value: "warm", status: "confirmed" },
            ]
          : []),
        { subject: "zone", fact: "sky", value: "clear", status: "confirmed" },
      ],
    },
    0n,
    base.template.pack.pack.policy.decisionIntervalMs,
  )!;
  return {
    ...base,
    state: createWorldState({ ...base.state, entities: [rag], elements }),
    schedules: [],
  };
}

it("the city keeps a day and the village keeps weather, with effects independent of band names", async () => {
  const spec = { ...GOLDEN_SPEC, actors: [["rag", null]] as const, initialRain: 0 };
  const city = withCloth(
    await environmentWorld(spec, {
      schemaVersion: 1,
      dayLengthMs: "4000",
      phases: [
        { name: "late", lightBand: "bright", startMs: "0" },
        { name: "early", lightBand: "dim", startMs: "2000", morning: true, drying: true },
      ],
    }),
    true,
  );
  const village = withCloth(
    await environmentWorld(spec, {
      schemaVersion: 1,
      weatherSegments: [
        { durationMs: "2000", temperatureBand: "cold" },
        { durationMs: "2000", temperatureBand: "mild", chills: "cold" },
      ],
    }),
    true,
  );
  const wait = (world: typeof city) =>
    decideVisitorWait({}, world.template.pack.pack.policy.environment, 0n, { until: "morning" });
  expect(wait(city)).toEqual({ ok: true, until: 2000n });
  expect(wait(village)).toMatchObject({ ok: false, code: "no-day" });
  const history = (world: typeof city) =>
    runChain(world, "cycle", 2000n).events.flatMap((e): unknown[] =>
      e.type === "elements.changed"
        ? [e.payload.things.rag]
        : e.type === "environment.phase-changed" || e.type === "weather.transitioned"
          ? [e.type]
          : [],
    );
  expect(history(city)).toEqual([
    { wetness: "damp", heat: "warm" },
    "environment.phase-changed",
    { wetness: "dry", heat: "warm" },
  ]);
  expect(history(village)).toEqual([
    { wetness: "damp", heat: "warm" },
    "weather.transitioned",
    { wetness: "damp", heat: "cold" },
  ]);
});

it("journals the same exposure across bounded pauses and weather boundaries", async () => {
  const base = await environmentWorld({
    ...GOLDEN_SPEC,
    actors: [["rag", null]],
    phases: [["day", 0, "amber", true]],
    segments: [
      [2000, 10000, "frost", "freezing"],
      [22000, 0, "cold"],
    ],
  });
  const start = withCloth(base);
  const full = runChain(start, "elements", 4000n);
  const { input } = full.calls[0]!;
  const live = LiveWorld.from(start.state);
  const outcome = executeWorldKernel(
    { ...input, partition: { ...input.partition, state: live.current } },
    { live, mode: "production" },
  );
  if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
  expect(live.state).toEqual(full.world.state);
  const replay = LiveWorld.from(start.state);
  for (const event of outcome.result.events) replay.replay(event);
  expect(replay.state).toEqual(full.world.state);
  const split = runChain(start, "split", 4000n, 8, 2);
  expect(split.incomplete).toBeGreaterThan(0);
  expect(split.world.state).toEqual(full.world.state);
  expect(split.events.reduce(reduceWorldEvent, start.state)).toEqual(full.world.state);
  expect(
    full.events.flatMap((e) =>
      e.type === "elements.changed" ? [[e.simulationTime, e.payload.things.rag]] : [],
    ),
  ).toEqual([
    [1000n, { wetness: "soaked", heat: "frozen" }],
    [2000n, { wetness: "damp", heat: "cold" }],
    [3000n, { wetness: "dry", heat: "warm" }],
    [4000n, { wetness: "dry", heat: "warm" }],
  ]);
});

it("checks the current owner's permission again before spread and burnout", async () => {
  const base = await environmentWorld({
    ...GOLDEN_SPEC,
    actors: [
      ["rag", null],
      ["stick", null],
    ],
    segments: [[24000, 0, "mild"]],
  });
  const visitors = ["one", "two"].map((id) => ({
    principalId: id,
    worldMembershipId: id,
    personaId: id,
    spaceId: "zone",
    placedBy: id,
    turn: 1,
    discoveries: [],
    crossings: [],
  }));
  const carrier = { kind: "persona", personaId: "one" };
  const owner = { kind: "persona", personaId: "two" };
  const elements = initialWorldElements(
    {
      fire: true,
      entities: [{ id: "rag" }, { id: "stick" }],
      elementClasses: [{ material: "linen", class: "cloth" }],
      facts: [
        ...["rag", "stick"].map((subject) => ({
          subject,
          fact: "material",
          value: "linen",
          status: "confirmed",
        })),
        { subject: "rag", fact: "heat", value: "burning", status: "confirmed" },
      ],
    },
    0n,
    base.template.pack.pack.policy.decisionIntervalMs,
  )!;
  const world = (allow: boolean) => ({
    ...base,
    schedules: [],
    state: createWorldState({
      ...base.state,
      elements,
      visitors,
      entities: base.state.entities.map(({ actor: _, ...thing }) => ({
        ...thing,
        heldBy: carrier,
        ...(thing.objectId === "stick" && {
          ownership: { owner, by: "claim", since: 0n, ...(allow && { allows: [carrier] }) },
        }),
      })),
    } as unknown as WorldState),
  });
  const blocked = runChain(world(false), "without", 1000n);
  expect(blocked.world.state.elements?.things.stick?.heat).toBe("cold");
  // No carrier or setter. An authored flame cannot even warm someone else's fuel.
  const alone = world(false);
  const loose = alone.state.entities.map(({ heldBy: _, ...thing }) => thing);
  const anonymous = runChain(
    { ...alone, state: createWorldState({ ...alone.state, entities: loose }) },
    "anonymous",
    1000n,
  );
  expect(anonymous.world.state.elements?.things.stick?.heat).toBe("cold");
  const lit = runChain(world(true), "with", 1000n).world;
  expect(lit.state.elements?.things.stick).toMatchObject({
    heat: "burning",
    by: "persona:one",
    burnt: 0,
  });
  const stick = lit.state.entities.find((e) => e.objectId === "stick")!;
  const revoked = {
    ...lit,
    state: applyOwnershipConsent(lit.state, {
      objectId: stick.objectId,
      owner: stick.ownership!.owner!,
      to: stick.heldBy!,
      allowed: false,
    }),
  };
  expect(runChain(revoked, "revoked", 3000n).world.state.elements?.things.stick?.burnt).toBe(0);
  expect(runChain(lit, "burn", 3000n).world.state.elements?.things.stick?.ash).toBe(true);
});

it("leaves unclassified materials unchanged through cold rain, sun and fire", async () => {
  const base = await environmentWorld({
    ...GOLDEN_SPEC,
    actors: [
      ["cup", null],
      ["pot", null],
      ["lamp", null],
    ],
    phases: [["day", 0, "amber", true]],
    segments: [
      [2000, 10000, "frost", "freezing"],
      [22000, 0, "cold"],
    ],
  });
  const entities = base.state.entities.map(({ actor: _, ...thing }) => thing);
  const elements = initialWorldElements(
    {
      entities: entities.map(({ objectId }) => ({ id: objectId })),
      fire: true,
      elementClasses: [{ material: "pine", class: "wood" }],
      facts: [
        ...["cup", "pot"].flatMap((subject) => [
          { subject, fact: "material", value: "unknown", status: "confirmed" },
          { subject, fact: "wetness", value: "damp", status: "confirmed" },
          { subject, fact: "heat", value: subject === "cup" ? "hot" : "cold", status: "confirmed" },
        ]),
        { subject: "lamp", fact: "material", value: "pine", status: "confirmed" },
        { subject: "lamp", fact: "heat", value: "burning", status: "sealed" },
      ],
    },
    0n,
    base.template.pack.pack.policy.decisionIntervalMs,
  )!;
  const state = createWorldState({ ...base.state, entities, elements });
  const { events } = runChain({ ...base, state, schedules: [] }, "weather", 2000n);
  const steps = events.flatMap((e) => (e.type === "elements.changed" ? [e.payload.things] : []));
  expect(steps).toHaveLength(2);
  for (const things of steps)
    expect(things).toMatchObject({
      cup: { wetness: "damp", heat: "hot" },
      pot: { wetness: "damp", heat: "cold" },
      lamp: { heat: "burning" },
    });
});
