// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 3
// test-claim: Equal-state authored personality choices persist and match the scenario golden
//   through the native owner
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
              const annex = { kind: "seek-food", targetObjectId: "beacon.annex" };
              const larder = { kind: "seek-food", targetObjectId: "beacon.larder" };
              const preferred = { personalityPreference: 10000n, personalityAversion: 0n };
              const avoided = { personalityPreference: 0n, personalityAversion: 10000n };
              expect(decisions.slice(0, 2)).toMatchObject([
                {
                  objectId: "beacon.master",
                  candidates: expect.arrayContaining([
                    expect.objectContaining({
                      action: annex,
                      features: expect.objectContaining(preferred),
                    }),
                    expect.objectContaining({
                      action: larder,
                      features: expect.objectContaining(avoided),
                    }),
                  ]),
                },
                {
                  objectId: "beacon.visitor",
                  candidates: expect.arrayContaining([
                    expect.objectContaining({
                      action: annex,
                      features: expect.objectContaining(avoided),
                    }),
                    expect.objectContaining({
                      action: larder,
                      features: expect.objectContaining(preferred),
                    }),
                  ]),
                },
              ]);
            },
          });
          expect(reportNativeParity(runs)).toEqual([]);
        },
        { ruleExecution: "on" },
      ),
  );
});
