import type { PrivacyCeiling } from "@clockgrove/contracts";
import { firstPreviewDecisionChange } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { needs, utilityWorld, WITH } from "./decisions.scenario.js";
import { routineTracesOf, runChain } from "./environment.scenario.js";

it("compares the first recorded choice with the no-pond control under both cognition ceilings", async () => {
  const initial = [needs(0, 0, 6000)];
  const controlWorld = await utilityWorld(WITH({ initial }));
  const previewWorld = await utilityWorld(
    WITH({ initial, items: [{ id: "pond-1", kind: "water", at: [2000, 0], quantity: 500 }] }),
  );
  const ceiling: PrivacyCeiling = { version: 1, allowedCategories: ["private_cognition"] };
  const control = { ceiling, choices: routineTracesOf(runChain(controlWorld, "no-pond", 3000n)) };
  const preview = { ceiling, choices: routineTracesOf(runChain(previewWorld, "pond", 3000n)) };
  const decision = {
    label: "consequence",
    status: "changed",
    simulationTime: "0",
    actorId: "t-weather",
    control: { kind: "stay", targetObjectId: null },
    preview: { kind: "seek-water", targetObjectId: "pond-1" },
  };
  expect(firstPreviewDecisionChange(control, preview)).toEqual(decision);
  const chunked = routineTracesOf(runChain(previewWorld, "pond-stepped", 3000n, 1));
  expect(firstPreviewDecisionChange(preview, { ceiling, choices: chunked })).toEqual({
    label: "consequence",
    status: "unchanged",
  });
  expect(firstPreviewDecisionChange({ ceiling, choices: [] }, preview)).toEqual({
    ...decision,
    control: null,
  });
  expect(firstPreviewDecisionChange(control, { ceiling, choices: [] })).toEqual({
    ...decision,
    preview: null,
  });
  const hidden = {
    ceiling: { version: 1, allowedCategories: ["public_scene"] } satisfies PrivacyCeiling,
    get choices(): never {
      throw new Error("withheld source was read");
    },
  };
  expect(firstPreviewDecisionChange(control, hidden)).toEqual({
    label: "consequence",
    status: "withheld",
  });
  expect(firstPreviewDecisionChange(hidden, preview)).toEqual({
    label: "consequence",
    status: "withheld",
  });
});
