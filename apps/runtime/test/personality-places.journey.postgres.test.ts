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
    "pins native choices and stored personality features against the golden",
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
              expect(
                decisions.slice(0, 2).map(({ candidates }) =>
                  [1, 4].map((index) => {
                    const { personalityPreference, personalityAversion } =
                      candidates[index].features;
                    return [personalityPreference, personalityAversion];
                  }),
                ),
              ).toEqual([
                [
                  [10000n, 0n],
                  [0n, 10000n],
                ],
                [
                  [0n, 10000n],
                  [10000n, 0n],
                ],
              ]);
            },
          });
          expect(reportNativeParity(runs)).toEqual([]);
        },
        { ruleExecution: "on" },
      ),
  );
});
