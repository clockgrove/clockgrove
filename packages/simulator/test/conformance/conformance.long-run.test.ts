import { basename } from "node:path";
import { describe, expect, it } from "vitest";
import { discoverPackDirectories, loadPack, SMALL_PACKS } from "./pack-source.js";
import { ResourceLedger } from "./runtime.js";
import { checkScenarios } from "./scenarios.js";

/**
 * Long-run suite (pnpm test:long-run) for every committed pack outside the small fixture packs.
 * Every scenario is replayed in Node against its reference, one test per scenario; per PR the
 * conformance suite replays only its fixed set (`PR_SCENARIOS`). workerd replays only the fixed
 * `WORKERD_SCENARIOS` set, which covers every scenario step kind, against the references Node wrote at
 * `pnpm run goldens:regenerate`; an equal whole-output SHA-256 there is Node/workerd parity for that set.
 */
const directories = discoverPackDirectories().filter(
  (directory) => !SMALL_PACKS.includes(basename(directory)),
);
const RUNTIME_TIMEOUT = 240000;
// Decision: three workerd sessions for the workerd set, one per scenario, on the 4-core
// Qualification runner; one core is left to the rest of the run.
const WORKERS_SESSIONS = 3;
/**
 * The scenarios each pack replays in workerd. Together they cover every scenario step kind:
 * birth-and-parentage restarts and advances fast-forward; food-decay-and-conservation commands,
 * advances fast-forward and retries; walk-out-of-den advances live and commands; weathered-rock
 * (playground's only scenario) commands and advances live. Long-horizon Node/workerd identity is
 * proven by the Qualification wave1-long-runs job (`pnpm run qualify:wave1:long-runs`: the 30-day
 * and one-year runs of fixture and fixture/reference, byte-identical Node and workerd bundles) and
 * by packages/kernel/test/weather-needs.long-run.test.ts, so this suite does not replay every
 * scenario in workerd.
 */
const WORKERD_SCENARIOS: Readonly<Record<string, readonly string[]>> = {
  reference: ["birth-and-parentage", "food-decay-and-conservation", "walk-out-of-den"],
  playground: ["weathered-rock"],
  tallowmere: ["tallowmere-hub"],
  "mirror-room": ["mirror-room-surviving-testimony", "mirror-room-traces"],
  wickerfold: ["wickerfold-day"],
};

// Loaded at collection time so each scenario gets its own test.
const packs = await Promise.all(directories.map((directory) => loadPack(directory)));

describe("pack conformance", () => {
  for (const pack of packs) {
    describe(`pack ${pack.name}`, () => {
      for (const scenario of pack.scenarios) {
        it(
          `replays scenario ${scenario.name} in Node and matches its golden`,
          async () => {
            await checkScenarios({ ...pack, scenarios: [scenario] }, new ResourceLedger(), {
              workers: false,
              ruleIntents: false,
            });
          },
          RUNTIME_TIMEOUT,
        );
      }

      it(
        "replays its workerd set in workerd and matches the goldens Node wrote",
        async () => {
          const names = WORKERD_SCENARIOS[pack.name];
          expect(names, `pack ${pack.name} has no entry in WORKERD_SCENARIOS`).toBeDefined();
          const selected = pack.scenarios.filter((scenario) => names!.includes(scenario.name));
          expect(selected.map((scenario) => scenario.name)).toEqual(names);
          await checkScenarios({ ...pack, scenarios: selected }, new ResourceLedger(), {
            node: false,
            workersSessions: WORKERS_SESSIONS,
          });
        },
        RUNTIME_TIMEOUT,
      );
    });
  }
});
