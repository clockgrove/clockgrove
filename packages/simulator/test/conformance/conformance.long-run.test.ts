import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { buildWorldPack, decodeResource } from "@clockgrove/world-pack-sdk";
import { describe, expect, it } from "vitest";
import { createSimulatorPackPorts } from "../../src/genesis.js";
import { runScenario } from "../../src/scenario/index.js";
import { sha256Hex } from "../fixtures/lamp-hall.js";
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

// Decision (PR 2218): native-parity.long-run.test.ts runs each plan of Wickerfold's soak in a process
// of its own, so nothing there compares the two. Every other pack's soak is compared there.
const SOAKS_COMPARED_HERE = ["wickerfold"];
// Decision: twice the limit of one thirty-day scenario, since a soak has two plans of thirty days.
const SOAK_TIMEOUT = 2 * RUNTIME_TIMEOUT;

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

      if (SOAKS_COMPARED_HERE.includes(pack.name))
        it(
          "ends its thirty-day soak alike in daily steps and in one aggregate",
          async () => {
            const ports = { sha256: sha256Hex };
            const built = await buildWorldPack(pack.source, createSimulatorPackPorts(ports));
            if (!built.ok) throw new Error(JSON.stringify(built.error));
            const scenario = decodeResource(
              await readFile(join(pack.directory, "long-runs/long-run-30-days.json")),
              "long-runs/long-run-30-days.json",
            );
            const ran = await runScenario(
              { artifact: built.value.artifact, source: pack.source, scenario },
              ports,
            );
            if (!ran.ok) throw new Error(JSON.stringify(ran.error));
            expect(ran.value.bundle.assertions.map(({ id, passed }) => [id, passed])).toEqual([
              ["replay-matches", true],
              ["aggregate-replay-matches", true],
              ["small-step-equals-aggregate", true],
            ]);
          },
          SOAK_TIMEOUT,
        );
    });
  }
});
