// test-tier: 2
// test-seconds: 453.6
// test-claim: Every scenario of every pack run on the native owner matches its golden run over a
//   long run
// test-reason: A long-horizon run (30 days or more): nightly, bounded by its own budget.

import { describe, expect, it } from "vitest";
import foodPublic from "../../../scripts/ci/food-public-command-reference.json" with {
  type: "json",
};
import { SCENARIOS } from "./journal-long-runs.js";
import { runDifferentialObserverPolicy } from "./world-owner/differential-perception.js";
import {
  isNativeWorldOwnerChild,
  type NativeWorldOwner,
  runNativeWorldOwnerProcess,
} from "./world-owner/native-harness.js";
import {
  nativeScenarioParity,
  reportNativeParity,
  withNativeParityOwner,
} from "./world-owner/native-parity.js";
import { nativeTeachingLesson } from "./world-owner/native-teaching.js";
import { scenarioProjection } from "./world-owner/scenario-obligations.js";

// Qualification runs every Wave 1 scenario, variant and 30-day soak. PRs run native-parity.postgres.test.ts.

const FILE = "apps/runtime/test/native-parity.long-run.test.ts";
// Plans where rule-split public advances read cognition at their own command boundary.
const REFERENCE_PUBLIC_READS: ReadonlyMap<string, readonly string[]> = new Map([
  ["learned-snack-dish", ["main", "control"]],
  ["familiar-neighbour", ["main"]],
  ["cedar-growth", ["offline"]],
]);
// These goldens include state changes made by rule-authored commands. Replay their firings natively.
const RULE_SCENARIOS: ReadonlyMap<string, readonly string[]> = new Map([
  ["fixture", ["rule-chain", "neutral-conformance"]],
  ["fixture/personality", ["personality-places"]],
  ["fixture/routines", ["family-rain"]],
  ["fixture/reference", [...REFERENCE_PUBLIC_READS.keys(), "elder-teaches-young"]],
  ["playground", ["weathered-rock"]],
  ["mirror-room", ["mirror-room-surviving-testimony", "mirror-room-traces"]],
]);

// Rule-dependent scenario cases in the shared pack proofs. Food and perception have dedicated proofs.
const RULE_PROJECTIONS = new Set([
  "cedar-growth",
  "neutral-conformance",
  "weathered-rock",
  "mirror-room-surviving-testimony",
  "mirror-room-traces",
]);

// These plans also retain their original independent rules-off comparison.
const RULE_CONTROLS = new Set([
  "fixture/neutral-conformance",
  "fixture/reference/food-decay-and-conservation",
  "fixture/reference/differential-perception",
  "fixture/reference/stale-snack-dish",
  ...[...REFERENCE_PUBLIC_READS.keys()].map((scenario) => `fixture/reference/${scenario}`),
  "playground/weathered-rock",
]);

// The complete reference pack took 19m36s in Qualification 47918324326 and hit its 20m
// subprocess limit in 47927497145. Keep its parent below the 30-minute evidence deadline.
const LONG_GOLDENS_TIMEOUT_MS = 25 * 60_000;
// Decision (PR 2218): Wickerfold's growers work, and all perceive it, through every day of its month
// and of both plans of its soak, at about 24 s a day on a busy machine. Its scenarios therefore get
// the same limit, and each plan of the soak its own process. The soak's assertion that both plans
// end alike is conformance.long-run.test.ts's, in packages/simulator.
const SOAK_PLANS: ReadonlyMap<string, readonly string[]> = new Map([
  ["wickerfold", ["main", "aggregate"]],
]);
const LONG_PACKS = new Set(["fixture/reference", ...SOAK_PLANS.keys()]);

function nativeProcess(name: string, pack: string, testNamePattern: string, timeoutMs = 120_000) {
  it.skipIf(isNativeWorldOwnerChild())(
    name,
    ({ task }) =>
      runNativeWorldOwnerProcess(FILE, pack, {
        launcher: task.fullTestName,
        vitestConfig: "apps/runtime/vitest.long-run.config.ts",
        inheritOutput: "bounded",
        testNamePattern,
        timeoutMs,
      }),
    timeoutMs + (timeoutMs === 120_000 ? 30_000 : 120_000),
  );
}

async function ruleProjection(owner: NativeWorldOwner, scenario: string, run: string) {
  // Parity fixtures are command callers. Add observation only after the authored commands.
  await owner.sql(`
    UPDATE clockgrove.world_memberships SET grants = array_append(grants, 'runtime:world-observe')
    WHERE principal_id = 'principal-runtime' AND timeline_id = '${owner.scope.timelineId}'
      AND NOT ('runtime:world-observe' = ANY(grants))`);
  await scenarioProjection(owner, `${scenario}-${run}`);
}

function ruleProof(
  name: string,
  pack: string,
  proof: string,
  verify: Parameters<typeof withNativeParityOwner>[0],
  timeoutMs = 120_000,
) {
  const run = () => withNativeParityOwner(verify, { ruleExecution: "on" });
  nativeProcess(name, pack, proof, timeoutMs);
  it.skipIf(!isNativeWorldOwnerChild())(proof, run, timeoutMs);
}

describe.concurrent("Wave 1 scenarios through the native owner match the pure simulator (long run)", () => {
  const packs = new Set<string>(SCENARIOS.map(([name]) => name));
  for (const pack of new Set([...packs, ...RULE_SCENARIOS.keys()])) {
    const referencePack = pack === "fixture/reference";
    if (packs.has(pack)) {
      const name = `runs every ${pack} scenario natively`;
      const timeoutMs = LONG_PACKS.has(pack) ? LONG_GOLDENS_TIMEOUT_MS : 1_200_000;
      nativeProcess(name, pack, "matches every golden run", timeoutMs);
      for (const plan of SOAK_PLANS.get(pack) ?? [])
        nativeProcess(
          `runs the ${pack} soak's ${plan} plan natively`,
          pack,
          `matches the soak's ${plan} plan`,
          timeoutMs,
        );
    }
    const scenarios = RULE_SCENARIOS.get(pack);
    if (!scenarios) continue;
    ruleProof(
      `runs the ${pack} rule scenarios natively`,
      pack,
      `matches the committed ${pack} rule goldens with native rule execution`,
      async (owner) => {
        for (const scenario of scenarios) {
          if (scenario === "elder-teaches-young") {
            expect(reportNativeParity(await nativeTeachingLesson(owner))).toEqual([]);
            continue;
          }
          const plans = referencePack ? REFERENCE_PUBLIC_READS.get(scenario) : undefined;
          const runs = await nativeScenarioParity(owner, scenario, {
            rules: true,
            ...(plans ? { publicCommandReads: plans } : {}),
            async inspectRun(run) {
              if (RULE_PROJECTIONS.has(scenario)) await ruleProjection(owner, scenario, run);
            },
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
                  "learned:belief:6e77e833ccc5c57e4d0c1e1bfcfd7e4840af519badb82783ff892b532c180c44@7",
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
          if (scenario === "rule-chain") {
            // One run replaces the owner midway, the other does not.
            expect(runs.map(({ run, restarts }) => [run, restarts])).toEqual([
              ["main", 1],
              ["uninterrupted", 0],
            ]);
          }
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
              expect(run.consolidations?.actual).toMatch(/consolidation:[0-9a-f]+ committed [1-9]/);
              // The authored first-free-wake assertion after four days without reinforcement.
              expect(run.learned?.actual).toContain(
                'fixture.keeper 9284986047 {"kind":"seek-food","targetObjectId":"fixture.snack-dish"} beliefs=learned:',
              );
            }
          }
        }
      },
      referencePack ? 1_200_000 : undefined,
    );
  }

  it.skipIf(!isNativeWorldOwnerChild())(
    "matches every golden run",
    () =>
      withNativeParityOwner(async (owner) => {
        const scenarios = SCENARIOS.filter(
          ([pack, scenario]) =>
            pack === owner.packName &&
            (!RULE_SCENARIOS.get(pack)?.includes(scenario) ||
              RULE_CONTROLS.has(`${pack}/${scenario}`)),
        );
        expect(new Set(scenarios.map(([, name]) => name)).size).toBe(scenarios.length);
        const mismatches: string[] = [];
        for (const [, scenario] of scenarios) {
          const runs = await nativeScenarioParity(owner, scenario);
          expect([...new Set(runs.map((run) => run.scenario))]).toEqual([scenario]);
          // Only a rules-on result is the canonical manifest row for a rule-controlled scenario.
          const label = RULE_CONTROLS.has(`${owner.packName}/${scenario}`)
            ? "rules-off control"
            : "parity";
          mismatches.push(...reportNativeParity(runs, label));
        }
        if (!SOAK_PLANS.has(owner.packName))
          mismatches.push(
            ...reportNativeParity(
              await nativeScenarioParity(owner, "long-run-30-days", { directory: "long-runs" }),
            ),
          );
        expect(mismatches).toEqual([]);
      }),
    LONG_GOLDENS_TIMEOUT_MS,
  );
  for (const plan of new Set([...SOAK_PLANS.values()].flat()))
    it.skipIf(!isNativeWorldOwnerChild())(
      `matches the soak's ${plan} plan`,
      () =>
        withNativeParityOwner(async (owner) => {
          const runs = await nativeScenarioParity(owner, "long-run-30-days", {
            directory: "long-runs",
            plan,
          });
          expect(runs.map(({ run }) => run)).toEqual([plan]);
          expect(reportNativeParity(runs)).toEqual([]);
        }),
      LONG_GOLDENS_TIMEOUT_MS,
    );

  for (const [policy, fixture] of [
    ["pack", "fixture/reference"],
    ["scenario", "fixture/reference+differential-perception"],
  ] as const) {
    ruleProof(
      `runs differential perception natively under the ${policy} policy`,
      fixture,
      `checks stored differential receipts under the ${policy} policy`,
      async (owner) => {
        await runDifferentialObserverPolicy(owner, policy);
        if (policy === "pack") await ruleProjection(owner, "differential-perception", "main");
      },
    );
  }

  ruleProof(
    "runs the food public commands natively",
    "fixture/reference",
    "pins the food public-command boundary",
    async (owner) => {
      const runs = await nativeScenarioParity(owner, "food-decay-and-conservation", {
        inspectRun: (run) => ruleProjection(owner, "food-decay-and-conservation", run),
        rules: true,
        onRoutineDecisions(_run, decisions) {
          const { payload, simulationTime } = foodPublic.decisionEvent;
          const wakes = decisions.filter(
            (d) => d.objectId === payload.objectId && d.simulationTime === BigInt(simulationTime),
          );
          expect(wakes).toMatchObject([
            { selectedAction: payload.action, beliefRefs: foodPublic.decisionBeliefRefs },
          ]);
        },
      });
      expect(reportNativeParity(runs, "public-command parity")).toEqual([]);
    },
  );

  ruleProof(
    "runs the stale snack decisions natively",
    "fixture/reference",
    "matches both stale snack plans against their committed rule goldens",
    async (owner) => {
      const runs = await nativeScenarioParity(owner, "stale-snack-dish", {
        rules: true,
        publicCommandReads: ["main", "control"],
        onRoutineDecisions(plan, decisions) {
          const keeperAt = (at: bigint) => {
            const wakes = decisions.filter(
              (d) => d.objectId === "fixture.keeper" && d.simulationTime === at,
            );
            expect(wakes).toHaveLength(1);
            return wakes[0]!;
          };
          const dish = { kind: "seek-food", targetObjectId: "fixture.snack-dish" };
          const trash = { kind: "seek-food", targetObjectId: "fixture.trash-can" };
          const next = keeperAt(8_766_586_047n);
          expect(next).toMatchObject({ selectedAction: trash });
          if (plan !== "main") return;
          // Before arrival the keeper trusts a remembered dish. At the dish it reads the
          // contradictory observation, then excludes the remembered target on its next wake.
          expect(keeperAt(8_726_400_000n)).toMatchObject({
            selectedAction: dish,
            beliefRefs: [
              "learned:belief:f32d811cf7a262e5279473ca7222307faa900e5b2ee3419115f7d79066195bfa@1",
            ],
            candidates: expect.arrayContaining([
              expect.objectContaining({
                action: dish,
                features: expect.objectContaining({ perceived: 0n, freshness: 7500n }),
              }),
            ]),
          });
          const arrived = keeperAt(8_726_419_207n);
          expect(arrived.candidates).toContainEqual(
            expect.objectContaining({
              action: dish,
              excludedReason: "unavailable",
              features: expect.objectContaining({ perceived: 10000n, freshness: 0n }),
            }),
          );
          expect(next.candidates).toContainEqual(
            expect.objectContaining({ action: dish, excludedReason: "believed-unavailable" }),
          );
        },
      });
      expect(runs.map((run) => run.run)).toEqual(["main", "control"]);
      expect(reportNativeParity(runs)).toEqual([]);
      for (const run of runs) expect(run.firings?.actual).toContain('"disposition":"committed"');
    },
  );
});
