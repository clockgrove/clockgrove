import { join } from "node:path";
import { buildWorldPack } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { createSimulatorPackPorts } from "../../src/index.js";
import { loadPack, WORLDS_ROOT } from "../conformance/pack-source.js";
import { ports, runOk } from "./harness.js";

type Rec = Record<string, any>;
const KEEPER = "fixture.keeper";
const TRASH = "fixture.trash-can";
const DISH = "fixture.snack-dish";
const LAST_TRASH_MEAL = 8939386047n;
const FREE_CHOICE = LAST_TRASH_MEAL + 4n * 86_400_000n;

function keeperChoices(run: Rec) {
  return (run.decisions as Rec[])
    .filter((entry) => entry.kind === "routine" && entry.decision.objectId === KEEPER)
    .map((entry) => entry.decision as Rec);
}

it("decays the unreinforced trash habit before the keeper's first changed free choice", async () => {
  const pack = await loadPack(join(WORLDS_ROOT, "fixture", "reference"));
  const built = await buildWorldPack(pack.source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(built.error.message);
  const file = pack.scenarios.find((entry) => entry.name === "cedar-growth");
  if (!file) throw new Error("cedar-growth is missing");
  const full = file.document as Rec;
  // The conformance golden runs the full month. Stop this paired control at the first free wake.
  const untilChoice = (steps: Rec[]) => [
    ...steps.slice(0, -1),
    { ...steps.at(-1), to: FREE_CHOICE },
  ];
  const scenario = {
    ...full,
    steps: untilChoice(full.steps),
    variants: full.variants.map((v: Rec) => ({ ...v, steps: untilChoice(v.steps) })),
    assertions: [],
    equivalences: [],
  };
  const input = { source: pack.source, artifact: built.value.artifact };
  const enabled = (await runOk({ ...input, scenario })).bundle;
  const control = (await runOk({ ...input, scenario: { ...scenario, consolidation: "off" } }))
    .bundle;
  expect(enabled.runs.map((run) => run.name)).toEqual(["main", "offline"]);
  for (const [index, current] of enabled.runs.entries()) {
    const previous = control.runs[index]!;
    for (const run of [previous, current]) {
      // The dependent crosses the snack geofence at the same authored cut in both modes.
      expect(run.rules?.firings).toContainEqual(
        expect.objectContaining({
          ruleId: "fixture.snack-entered",
          disposition: "committed",
          trigger: {
            kind: "geofence",
            firedAt: 8_942_400_000n,
            key: "8942400000/fixture.dependent",
          },
        }),
      );
      expect(run.events).toContainEqual(
        expect.objectContaining({
          simulationTime: 8_942_400_000n,
          type: "resource.transferred",
          payload: {
            fromObjectId: "fixture.household-water",
            toObjectId: "fixture.rule-tally",
            kind: "water",
            quantity: 1,
          },
        }),
      );
      expect(run.replay.matches).toBe(true);
      expect(run.replay.replayedStateHash).toBe(run.finalStateHash);
      expect(run.scheduledInputs).toContainEqual(
        expect.objectContaining({
          kind: "world.decision",
          dueAt: FREE_CHOICE,
          payload: { objectId: KEEPER, schemaVersion: 1 },
        }),
      );
    }
    const selected = (d: Rec) => [d.simulationTime, d.selectedAction];
    const before = keeperChoices(previous);
    const after = keeperChoices(current);
    expect(after.filter((d) => d.simulationTime < FREE_CHOICE).map(selected)).toEqual(
      before.filter((d) => d.simulationTime < FREE_CHOICE).map(selected),
    );
    const beforeWake = before.find((d) => d.simulationTime === FREE_CHOICE)!;
    const afterWake = after.find((d) => d.simulationTime === FREE_CHOICE)!;
    expect(beforeWake.selectedAction).toEqual({
      kind: "seek-food",
      targetObjectId: TRASH,
    });
    expect(afterWake.selectedAction).toEqual({ kind: "seek-food", targetObjectId: DISH });
    const history = (current.cognition!.beliefs as Rec[]).filter(
      (b) =>
        b.provenance.ownerActorId === KEEPER &&
        b.proposition.subject === TRASH &&
        b.simulationTime <= FREE_CHOICE,
    );
    const maintenance = history.filter((b) => b.status === "weakened");
    const lastMeal = history.filter((b) => b.status === "active").at(-1)!;
    expect(lastMeal).toMatchObject({
      simulationTime: Number(LAST_TRASH_MEAL),
      revision: 4,
      confidence: 10000,
    });
    expect(maintenance.map((b) => [b.revision, b.confidence])).toEqual([
      [5, 9000],
      [6, 8000],
      [7, 7000],
    ]);
    const receipts = current.cognition!.consolidations as Rec[];
    for (const b of maintenance) {
      const receipt = receipts.find((r) => r.consolidationId === b.consolidationId);
      expect(receipt?.committedEventIds).toContain(b.eventId);
    }
    const finalBelief = history.at(-1)!;
    const candidate = (d: Rec, id: string) =>
      (d.candidates as Rec[]).find(
        (c) => c.action.kind === "seek-food" && c.action.targetObjectId === id,
      )!;
    expect(beforeWake.beliefRefs).toContain(`learned:${lastMeal.beliefId}@${lastMeal.revision}`);
    expect(afterWake.beliefRefs).toContain(
      `learned:${finalBelief.beliefId}@${finalBelief.revision}`,
    );
    expect(candidate(beforeWake, TRASH).features.expectation).toBe(BigInt(lastMeal.confidence));
    expect(candidate(afterWake, TRASH).features.expectation).toBe(BigInt(finalBelief.confidence));
    expect(candidate(beforeWake, TRASH).score).toBe(43231266n);
    expect(candidate(afterWake, TRASH).score).toBeLessThan(candidate(afterWake, DISH).score);
  }
});
