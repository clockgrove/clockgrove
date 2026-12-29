// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 1
// test-claim: trusted and scenario advances can request the town event ceiling and the kernel refuses one more
import { executeWorldKernel } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import {
  advanceInput,
  environmentWorld,
  GOLDEN_SPEC,
} from "../../kernel/test/environment.scenario.js";
import { decodeScenario } from "../../simulator/src/scenario/document.js";
import { DUE_WORK_ADVANCE_BUDGET } from "../src/index.js";

it("admits the town event budget for trusted and scenario advances and refuses one more", async () => {
  expect(DUE_WORK_ADVANCE_BUDGET).toEqual({ maxInputs: 16, maxEvents: 409_600 });
  const scenario = (maxEvents: number) =>
    decodeScenario({
      kind: "clockgrove.scenario",
      schemaVersion: 1,
      name: "town",
      pack: { id: "town", version: "1" },
      steps: [{ kind: "advance", key: "day", mode: "fast-forward", to: 1n, maxEvents }],
    });
  const step = scenario(409_600).steps[0];
  if (step?.kind !== "advance") throw new Error("expected an advance");
  expect(step.maxEvents).toBe(409_600);
  expect(() => scenario(409_601)).toThrow(
    expect.objectContaining({ code: "MALFORMED_INPUT", path: "scenario.steps[0].maxEvents" }),
  );
  const world = await environmentWorld(GOLDEN_SPEC);
  const advance = (events: number) =>
    executeWorldKernel(
      advanceInput(world, "town", step.to, DUE_WORK_ADVANCE_BUDGET.maxInputs, events),
      { mode: "production" },
    );
  const accepted = advance(step.maxEvents);
  if (!accepted.ok) throw new Error(accepted.error.path);
  expect(accepted.result.state.simulationTime).toBe(1n);
  expect(advance(409_601)).toMatchObject({
    ok: false,
    error: { code: "invalid-input", path: "payload.maxEvents" },
  });
});
