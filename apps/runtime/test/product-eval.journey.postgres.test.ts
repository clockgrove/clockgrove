// test-tier: 2
// test-seconds: 26.43
// test-claim: Measures the ten scripted product journeys across the SDK and plain text with
//   isolated local roles.
// test-reason: Qualification exercises three independent full showcase launches with PostgreSQL and
//   native owners.

import { writeFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { investigatorJourney } from "../../../scripts/product-eval/investigator.js";
import { playerJourneys } from "../../../scripts/product-eval/player.js";
import { roleJourneys } from "../../../scripts/product-eval/roles.js";

it("observes the scripted showcase through the SDK and text client under separate journey roles", async () => {
  const player = await playerJourneys();
  const roles = await roleJourneys();
  const comparison = await investigatorJourney();
  const observations = {
    ...player,
    disclosures: [...player.disclosures, comparison.disclosure],
    textJourneys: [...player.textJourneys, ...roles, comparison.textJourney],
  };
  const output = process.env.CLOCKGROVE_PRODUCT_OBSERVATIONS;
  if (output) {
    await writeFile(output, JSON.stringify(observations), { flag: "wx" });
    return;
  }
  // Pin the seeded fixture only in the standalone regression test. Evaluation retains negative evidence.
  expect(observations.disclosures).toEqual([
    ...Array(8).fill({ mode: "canonical", label: null }),
    { mode: "cognitive", label: "Actor's subjective communication" },
    { mode: "canonical", label: null },
  ]);
  expect(observations.whyAvailability.map(({ available }) => available)).toEqual([
    true,
    true,
    true,
    true,
    true,
    true,
  ]);
  expect(observations.summaryCitations).toEqual({ items: 6, citedItems: 6, citations: 8 });
  expect(observations.actionDiversity).toEqual({ actions: 6, distinctActions: 3 });
  expect(observations.modelFreeLegibility).toEqual({
    modelCalls: 0,
    sceneRendered: true,
    statusRendered: true,
    actionsRendered: true,
  });
  expect(observations.textJourneys.map(({ journey, completed }) => [journey, completed])).toEqual([
    ["first-use", true],
    ["observe", true],
    ["converse", false],
    ["investigate", true],
    ["influence", true],
    ["return", true],
    ["why", false],
    ["author-preview", false],
    ["guide", false],
    ["counterfactual-why", false],
  ]);
}, 60_000);
