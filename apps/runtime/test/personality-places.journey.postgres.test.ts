import { describe, expect, it } from "vitest";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
} from "./world-owner/native-harness.js";
import {
  nativeScenarioParity,
  reportNativeParity,
  withNativeParityOwner,
} from "./world-owner/native-parity.js";

const FILE = "apps/runtime/test/personality-places.journey.postgres.test.ts";
describe("authored personality place choices", () => {
  it.skipIf(isNativeWorldOwnerChild())(
    "runs the personality fixture through the native owner",
    () =>
      runNativeWorldOwnerProcess(FILE, "fixture/personality", {
        testNamePattern: "pins native choices",
      }),
  );
  it.skipIf(!isNativeWorldOwnerChild())(
    "pins native choices and matches the committed golden",
    () =>
      withNativeParityOwner(
        async (owner) => {
          const runs = await nativeScenarioParity(owner, "personality-places", {
            compareDecisionsWithoutBeliefs: true,
            rules: true,
            onRoutineDecisions(_run, decisions) {
              expect(
                decisions
                  .slice(0, 2)
                  .map((decision) => [decision.objectId, decision.selectedAction]),
              ).toEqual([
                ["beacon.master", { kind: "seek-food", targetObjectId: "beacon.annex" }],
                ["beacon.visitor", { kind: "seek-food", targetObjectId: "beacon.larder" }],
              ]);
            },
          });
          expect(reportNativeParity(runs)).toEqual([]);
        },
        { ruleExecution: "on" },
      ),
  );
});
