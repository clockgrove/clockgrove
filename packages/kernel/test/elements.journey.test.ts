// test-tier: 0
// test-seconds: 1
// test-claim: World weather wets, freezes and dries fuel. A hold lights it, time spreads fire and a pour quenches it without spending another interval.

import { expect, it } from "vitest";
import { type ElementWorld, elementRules } from "../src/elements.js";
import { actOnElements, advanceElements } from "../src/world/elements.js";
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
    phases: [["day", 0, "bright"]],
    segments: [
      [2000, 10000, "freezing"],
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
  const rules = elementRules({ ...source, game: { fire: true } })!;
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
