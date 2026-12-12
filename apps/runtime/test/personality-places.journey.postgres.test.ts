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
              const preferred = { personalityPreference: 10000n, personalityAversion: 0n };
              const avoided = { personalityPreference: 0n, personalityAversion: 10000n };
              expect(decisions[0]).toHaveProperty(
                "candidates.1.features",
                expect.objectContaining(preferred),
              );
              expect(decisions[0]).toHaveProperty(
                "candidates.4.features",
                expect.objectContaining(avoided),
              );
              expect(decisions[1]).toHaveProperty(
                "candidates.1.features",
                expect.objectContaining(avoided),
              );
              expect(decisions[1]).toHaveProperty(
                "candidates.4.features",
                expect.objectContaining(preferred),
              );
            },
          });
          expect(reportNativeParity(runs)).toEqual([]);
        },
        { ruleExecution: "on" },
      ),
  );
});
