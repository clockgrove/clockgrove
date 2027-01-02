// test-tier: 2
// test-seconds: 28.2
// test-claim: Learned belief and relationship scenarios through the native owner match the pure
//   simulator
// test-reason: Nightly (question 3): the same claim on a second runtime or path; the single-path
//   claim is proven in tier 0 or 1.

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

// The learned cognition parity subset uses one bounded native process per subset. The full
// scenarios and 30-day runs are in native-parity.long-run.test.ts (pnpm test:long-run). So is the
// native rule-chain comparison; rule-firings.postgres.test.ts runs a rule chain on each PR.
const FILE = "apps/runtime/test/native-parity.postgres.test.ts";
const SUBSETS: readonly {
  readonly name: string;
  readonly pack: string;
  readonly scenarios: readonly string[];
  readonly runs: readonly string[];
}[] = [
  {
    name: "beliefs",
    pack: "fixture/reference",
    scenarios: [
      "food-decay-and-conservation", // an exact retry answered from the stored receipt
      "learned-snack-dish", // learned beliefs: the perception pass settles between commands (issue 498)
    ],
    runs: [
      "food-decay-and-conservation:main",
      "learned-snack-dish:main",
      "learned-snack-dish:control",
    ],
  },
  {
    // Relationships with evidence, the cap, harm and decay (issue 542).
    name: "relationships",
    pack: "fixture/reference",
    scenarios: ["familiar-neighbour"],
    runs: ["familiar-neighbour:main"],
  },
];
const childPack = isNativeWorldOwnerChild()
  ? (JSON.parse(process.env.CLOCKGROVE_WORLD_OWNER_FIXTURE ?? "{}") as { packName?: string })
      .packName
  : undefined;

describe.concurrent("Wave 1 scenarios through the native owner match the pure simulator", () => {
  for (const subset of SUBSETS)
    it.skipIf(isNativeWorldOwnerChild())(
      `runs the representative ${subset.pack} ${subset.name} subset natively`,
      async () => {
        await runNativeWorldOwnerProcess(FILE, subset.pack, {
          testNamePattern: `subset ${subset.name}$`,
        });
      },
      150_000,
    );

  for (const subset of SUBSETS)
    it.skipIf(childPack !== subset.pack)(
      `matches the golden for each run and rejects a mismatched final hash: subset ${subset.name}`,
      async () => {
        await withNativeParityOwner(async (owner) => {
          const runs = [];
          for (const scenario of subset.scenarios)
            runs.push(...(await nativeScenarioParity(owner, scenario)));
          expect(reportNativeParity(runs)).toEqual([]);
          expect(runs.map((run) => `${run.scenario}:${run.run}`)).toEqual(subset.runs);
          if (subset.name === "relationships") {
            // Every run whose golden records relationships is checked on its revisions.
            expect(
              runs
                .filter((run) => run.relationships !== undefined)
                .map((run) => `${run.scenario}:${run.run}`),
            ).toEqual(["familiar-neighbour:main"]);
            // Negative control: a run whose revisions differ from the golden's is reported.
            const [run] = runs;
            if (run?.relationships === undefined) throw new Error("no relationship run");
            expect(
              reportNativeParity([
                { ...run, relationships: { ...run.relationships, expected: "other" } },
              ]),
            ).toEqual([
              "fixture/reference/familiar-neighbour:main relationship revisions differ from the golden",
            ]);
            return;
          }
          expect(runs.some((run) => run.retries > 0)).toBe(true);
          // Every run whose golden records beliefs is checked on its beliefs and decisions too.
          expect(
            runs
              .filter((run) => run.learned !== undefined)
              .map((run) => `${run.scenario}:${run.run}`),
          ).toEqual(
            expect.arrayContaining(["learned-snack-dish:main", "learned-snack-dish:control"]),
          );
          // Negative control: a run whose final hash differs from the expected one is reported with
          // its pack, scenario, run and both hashes.
          const [first] = runs;
          if (first === undefined) throw new Error("no native run");
          const wrong = "0".repeat(64);
          expect(reportNativeParity([{ ...first, expected: wrong }])).toEqual([
            `fixture/reference/food-decay-and-conservation:main actual ${first.actual} != expected ${wrong}`,
          ]);
        });
      },
      120_000,
    );
});
