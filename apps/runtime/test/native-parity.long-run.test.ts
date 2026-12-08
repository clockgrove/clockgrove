import { describe, expect, it } from "vitest";
import { SCENARIOS } from "./journal-long-runs.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
} from "./world-owner/native-harness.js";
import {
  nativeScenarioParity,
  reportNativeParity,
  withNativeParityOwner,
} from "./world-owner/native-parity.js";

// pnpm test:long-run (qualification, not per-PR CI): every committed Wave 1 scenario and variant of
// each pack, and its 30-day long run, through bounded native processes. The per-PR subset is
// native-parity.postgres.test.ts.

import { nativeTeachingLesson } from "./world-owner/native-teaching.js";

const FILE = "apps/runtime/test/native-parity.long-run.test.ts";
const PACKS = [...new Set(SCENARIOS.map(([pack]) => pack))];
// These goldens include state changes made by rule-authored commands. Replay their firings natively.
const RULE_SCENARIOS: ReadonlyMap<string, readonly string[]> = new Map([
  ["fixture", ["rule-chain"]],
  ["fixture/reference", ["elder-teaches-young"]],
  ["mirror-room", ["mirror-room-surviving-testimony", "mirror-room-traces"]],
]);

describe.concurrent("Wave 1 scenarios through the native owner match the pure simulator (long run)", () => {
  for (const pack of PACKS)
    it.skipIf(isNativeWorldOwnerChild())(
      `runs every ${pack} scenario natively`,
      async () => {
        await runNativeWorldOwnerProcess(FILE, pack, {
          vitestConfig: "apps/runtime/vitest.long-run.config.ts",
          timeoutMs: 1_200_000,
          testNamePattern: "matches every golden run",
        });
      },
      1_320_000,
    );

  it.skipIf(!isNativeWorldOwnerChild())(
    "matches every golden run",
    async () => {
      await withNativeParityOwner(async (owner) => {
        const scenarios = SCENARIOS.filter(
          ([pack, scenario]) =>
            pack === owner.packName && !RULE_SCENARIOS.get(pack)?.includes(scenario),
        );
        const runs = [];
        for (const [, scenario] of scenarios)
          runs.push(...(await nativeScenarioParity(owner, scenario)));
        expect(new Set(runs.map((run) => run.scenario)).size).toBe(scenarios.length);
        // The 30-day run is the one that chains continuation chunks (fixture pack).
        runs.push(
          ...(await nativeScenarioParity(owner, "long-run-30-days", { directory: "long-runs" })),
        );
        // The Wave 3 manifest needs one real native result per committed golden. Cedar's
        // rules-off controls still assert every comparison, under their own evidence label.
        const mismatches = runs.flatMap((run) =>
          reportNativeParity(
            [run],
            run.pack === "fixture/reference" && run.scenario === "cedar-growth"
              ? "rules-off control"
              : "parity",
          ),
        );
        expect(mismatches).toEqual([]);
      });
    },
    1_200_000,
  );

  // Cedar retains both plans in ordinary native parity above. Additionally exercise its live
  // forgetting decisions with independently submitted public commands and the actual rule owner.
  for (const [pack, ruleScenarios] of RULE_SCENARIOS) {
    const cedar = pack === "fixture/reference";
    const scenarios = cedar ? [...ruleScenarios, "cedar-growth"] : ruleScenarios;
    const proof = `matches the committed ${pack} rule goldens with native rule execution`;
    it.skipIf(isNativeWorldOwnerChild())(
      `runs the ${pack} rule scenarios natively`,
      () =>
        runNativeWorldOwnerProcess(FILE, pack, {
          vitestConfig: "apps/runtime/vitest.long-run.config.ts",
          testNamePattern: proof,
          ...(cedar ? { timeoutMs: 1_200_000 } : {}),
        }),
      cedar ? 1_320_000 : 150_000,
    );
    it.skipIf(!isNativeWorldOwnerChild())(
      proof,
      async () => {
        await withNativeParityOwner(
          async (owner) => {
            for (const scenario of scenarios) {
              if (scenario === "elder-teaches-young") {
                expect(reportNativeParity(await nativeTeachingLesson(owner))).toEqual([]);
                continue;
              }
              const runs = await nativeScenarioParity(owner, scenario, {
                rules: true,
                ...(cedar ? { publicCommandReads: "offline" } : {}),
                onRoutineDecisions(_run, decisions) {
                  if (scenario !== "cedar-growth") return;
                  const wakes = decisions.filter(
                    (decision) =>
                      decision.simulationTime === 9_284_986_047n &&
                      decision.objectId === "fixture.keeper",
                  );
                  expect(wakes).toHaveLength(1);
                  expect(wakes[0]).toMatchObject({
                    selectedAction: { kind: "seek-food", targetObjectId: "fixture.snack-dish" },
                    beliefRefs: expect.arrayContaining([
                      "learned:belief:56aeb149417b269ff8eb87165cedafafebec27b581fbe2fb1531d4f3bc68033a@7",
                    ]),
                    candidates: expect.arrayContaining([
                      expect.objectContaining({
                        action: { kind: "seek-food", targetObjectId: "fixture.trash-can" },
                        features: expect.objectContaining({
                          expectation: 7_000n,
                        }),
                      }),
                    ]),
                  });
                },
              });
              expect(reportNativeParity(runs)).toEqual([]);
              if (scenario === "cedar-growth") {
                expect(runs.map((run) => run.run)).toEqual(["main", "offline"]);
                for (const run of runs) {
                  expect(run.consolidations?.actual).toMatch(
                    /consolidation:[0-9a-f]+ committed [1-9]/,
                  );
                  // The authored first-free-wake assertion after four days without reinforcement.
                  expect(run.learned?.actual).toContain(
                    'fixture.keeper 9284986047 {"kind":"seek-food","targetObjectId":"fixture.snack-dish"} beliefs=learned:',
                  );
                }
              }
            }
          },
          { ruleExecution: "on" },
        );
      },
      cedar ? 1_200_000 : 120_000,
    );
  }
});
