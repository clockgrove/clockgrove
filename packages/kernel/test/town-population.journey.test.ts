// test-tier: 0
// test-seconds: 5
// test-claim: A seeded town admits 12,800 households with needs, memories and scheduled lives and refuses overflow.

import {
  validateLearnedCognition,
  validateLifecyclePolicy,
  validateLifecycleState,
  validateWellbeingState,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import { town } from "./town.scenario.js";

it("admits a seeded town through the last resident and rejects the next record", async () => {
  const { state, template, schedules } = await town(12_800, "market");
  const ids = Array.from(
    { length: 12_800 },
    (_, index) => `resident-${String(index).padStart(5, "0")}`,
  );
  const lifecycle = state.lifecycle!;
  const wellbeing = state.wellbeing!;
  expect(
    state.entities
      .filter((e) => e.needs && e.lifecycle?.status === "active")
      .map((e) => e.objectId),
  ).toEqual(ids);
  expect(lifecycle.entries.map((e) => e.objectId)).toEqual(ids);
  expect(new Set(lifecycle.entries.map((e) => e.stageIndex))).toEqual(new Set([0, 1]));
  expect(lifecycle.households).toEqual(ids.map((id) => `home-${id}`));
  expect(lifecycle.entries.map((e) => e.householdId)).toEqual(lifecycle.households);
  expect(wellbeing.entries.map((e) => e.objectId)).toEqual(ids);
  expect(
    schedules
      .filter((item) => item.kind === "world.decision")
      .map((item) => item.tieBreakKey)
      .sort(),
  ).toEqual(ids);
  const memories = template.learnedCognition;
  validateLearnedCognition(memories);
  expect(memories.entries.filter((e) => e.kind === "memory").map((e) => e.actorId)).toEqual(ids);

  const extra = <T extends { objectId: string }>(entries: readonly T[]) => [
    ...entries,
    { ...entries[0], objectId: "resident-12800" },
  ];
  expect(() => validateLifecycleState({ ...lifecycle, entries: extra(lifecycle.entries) })).toThrow(
    /entries/,
  );
  expect(() =>
    validateLifecycleState({
      ...lifecycle,
      households: [...lifecycle.households, "home-resident-12800"],
    }),
  ).toThrow(/households/);
  expect(() => validateWellbeingState({ entries: extra(wellbeing.entries) })).toThrow(/entries/);
  const policy = template.pack.pack.policy;
  const kind = policy.lifecycle!.kinds[0]!;
  expect(() =>
    validateLifecyclePolicy(
      {
        schemaVersion: 2,
        kinds: [{ ...kind, reproduction: { ...kind.reproduction, maxPopulation: 12_801 } }],
      },
      policy.wellbeing,
    ),
  ).toThrow(/maxPopulation/);
});

it("repeats initial conditions only for the same seed", async () => {
  const sample = async (seed: string) =>
    (await town(128, seed)).state.wellbeing!.entries.map((e) => e.thirst);
  const original = await sample("market");
  expect(await sample("market")).toEqual(original);
  expect(await sample("harbour")).not.toEqual(original);
});
