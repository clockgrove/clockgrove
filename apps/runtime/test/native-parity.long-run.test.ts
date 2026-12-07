import { describe, expect, it } from "vitest";
import { SCENARIOS } from "./journal-long-runs.js";
import { runDifferentialObserverPolicy } from "./world-owner/differential-perception.js";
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

const FILE = "apps/runtime/test/native-parity.long-run.test.ts";
const PACKS = [...new Set(SCENARIOS.map(([pack]) => pack))];
// Plans where rule-split public advances read cognition at their own command boundary.
const REFERENCE_PUBLIC_READS: ReadonlyMap<string, readonly string[]> = new Map([
  ["learned-snack-dish", ["main", "control"]],
  ["familiar-neighbour", ["main"]],
  ["cedar-growth", ["offline"]],
]);
// These goldens include state changes made by rule-authored commands. Replay their firings natively.
const RULE_SCENARIOS: ReadonlyMap<string, readonly string[]> = new Map([
  ["fixture", ["rule-chain", "neutral-conformance"]],
  ["fixture/reference", [...REFERENCE_PUBLIC_READS.keys()]],
  ["playground", ["weathered-rock"]],
  ["mirror-room", ["mirror-room-surviving-testimony", "mirror-room-traces"]],
]);

// These plans also retain their original independent rules-off comparison.
const RULE_CONTROLS = new Set([
  "fixture/neutral-conformance",
  "fixture/reference/differential-perception",
  "fixture/reference/stale-snack-dish",
  ...[...REFERENCE_PUBLIC_READS.keys()].map((scenario) => `fixture/reference/${scenario}`),
  "playground/weathered-rock",
]);

describe.concurrent("Wave 1 scenarios through the native owner match the pure simulator (long run)", () => {
  for (const pack of PACKS)
    it.skipIf(isNativeWorldOwnerChild())(
      `runs every ${pack} scenario natively`,
      async () => {
        await runNativeWorldOwnerProcess(FILE, pack, {
          vitestConfig: "apps/runtime/vitest.long-run.config.ts",
          inheritOutput: "bounded",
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
            pack === owner.packName &&
            (!RULE_SCENARIOS.get(pack)?.includes(scenario) ||
              RULE_CONTROLS.has(`${pack}/${scenario}`)),
        );
        const covered = new Set<string>();
        const mismatches: string[] = [];
        for (const [, scenario] of scenarios) {
          const runs = await nativeScenarioParity(owner, scenario);
          for (const run of runs) covered.add(run.scenario);
          // Only a rules-on result is the canonical manifest row for a rule-controlled scenario.
          const label = RULE_CONTROLS.has(`${owner.packName}/${scenario}`)
            ? "rules-off control"
            : "parity";
          mismatches.push(...reportNativeParity(runs, label));
        }
        expect(covered.size).toBe(scenarios.length);
        const soak = await nativeScenarioParity(owner, "long-run-30-days", {
          directory: "long-runs",
        });
        expect([...mismatches, ...reportNativeParity(soak)]).toEqual([]);
      });
    },
    1_200_000,
  );

  for (const [policy, fixture] of [
    ["pack", "fixture/reference"],
    ["scenario", "fixture/reference+differential-perception"],
  ] as const) {
    const proof = `checks stored differential receipts under the ${policy} policy`;
    it.skipIf(isNativeWorldOwnerChild())(
      `runs differential perception natively under the ${policy} policy`,
      () =>
        runNativeWorldOwnerProcess(FILE, fixture, {
          vitestConfig: "apps/runtime/vitest.long-run.config.ts",
          inheritOutput: "bounded",
          testNamePattern: proof,
        }),
      150_000,
    );
    it.skipIf(!isNativeWorldOwnerChild())(
      proof,
      () =>
        withNativeParityOwner((owner) => runDifferentialObserverPolicy(owner, policy), {
          ruleExecution: "on",
        }),
      120_000,
    );
  }

  const staleSnackProof = "matches both stale snack plans against their committed rule goldens";
  it.skipIf(isNativeWorldOwnerChild())(
    "runs the stale snack decisions natively",
    () =>
      runNativeWorldOwnerProcess(FILE, "fixture/reference", {
        vitestConfig: "apps/runtime/vitest.long-run.config.ts",
        inheritOutput: "bounded",
        testNamePattern: staleSnackProof,
      }),
    150_000,
  );
  it.skipIf(!isNativeWorldOwnerChild())(
    staleSnackProof,
    () =>
      withNativeParityOwner(
        async (owner) => {
          const runs = await nativeScenarioParity(owner, "stale-snack-dish", {
            rules: true,
            publicCommandReads: ["main", "control"],
            onRoutineDecisions(plan, decisions) {
              const keeperAt = (at: bigint) =>
                decisions.filter((d) => d.objectId === "fixture.keeper" && d.simulationTime === at);
              const dish = { kind: "seek-food", targetObjectId: "fixture.snack-dish" };
              const trash = { kind: "seek-food", targetObjectId: "fixture.trash-can" };
              const next = keeperAt(8_766_586_047n);
              expect(next).toHaveLength(1);
              expect(next[0]).toMatchObject({ selectedAction: trash });
              if (plan !== "main") return;
              // Before arrival the keeper trusts a remembered dish. At the dish it reads the
              // contradictory observation, then excludes the remembered target on its next wake.
              const unseen = keeperAt(8_726_400_000n);
              expect(unseen).toHaveLength(1);
              expect(unseen[0]).toMatchObject({
                selectedAction: dish,
                beliefRefs: [
                  "learned:belief:320174969a709cb78079e8f95309a4545ddc1225e98dc6c53fdc379f1f59a4e0@1",
                ],
                candidates: expect.arrayContaining([
                  expect.objectContaining({
                    action: dish,
                    features: expect.objectContaining({ perceived: 0n, freshness: 7500n }),
                  }),
                ]),
              });
              const arrived = keeperAt(8_726_419_207n);
              expect(arrived).toHaveLength(1);
              expect(arrived[0]?.candidates).toEqual(
                expect.arrayContaining([
                  expect.objectContaining({
                    action: dish,
                    excludedReason: "unavailable",
                    features: expect.objectContaining({ perceived: 10000n, freshness: 0n }),
                  }),
                ]),
              );
              expect(next[0]?.candidates).toEqual(
                expect.arrayContaining([
                  expect.objectContaining({ action: dish, excludedReason: "believed-unavailable" }),
                ]),
              );
            },
          });
          expect(runs.map((run) => run.run)).toEqual(["main", "control"]);
          expect(reportNativeParity(runs)).toEqual([]);
          for (const run of runs)
            expect(run.firings?.actual).toContain('"disposition":"committed"');
        },
        { ruleExecution: "on" },
      ),
    120_000,
  );

  // The native owner executes the rule firings and records the decisions of each public advance.
  for (const [pack, scenarios] of RULE_SCENARIOS) {
    const referencePack = pack === "fixture/reference";
    const proof = `matches the committed ${pack} rule goldens with native rule execution`;
    it.skipIf(isNativeWorldOwnerChild())(
      `runs the ${pack} rule scenarios natively`,
      () =>
        runNativeWorldOwnerProcess(FILE, pack, {
          vitestConfig: "apps/runtime/vitest.long-run.config.ts",
          inheritOutput: "bounded",
          testNamePattern: proof,
          ...(referencePack ? { timeoutMs: 1_200_000 } : {}),
        }),
      referencePack ? 1_320_000 : 150_000,
    );
    it.skipIf(!isNativeWorldOwnerChild())(
      proof,
      async () => {
        await withNativeParityOwner(
          async (owner) => {
            for (const scenario of scenarios) {
              const plans = referencePack ? REFERENCE_PUBLIC_READS.get(scenario) : undefined;
              const runs = await nativeScenarioParity(owner, scenario, {
                rules: true,
                ...(plans ? { publicCommandReads: plans } : {}),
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
              if (plans) {
                for (const name of plans) {
                  const run = runs.find((candidate) => candidate.run === name);
                  expect(run?.learned?.actual).toContain("candidates=");
                  expect(run?.firings?.actual).toContain('"disposition":"committed"');
                }
              }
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
      referencePack ? 1_200_000 : 120_000,
    );
  }
});
