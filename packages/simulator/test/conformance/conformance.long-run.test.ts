import { basename } from "node:path";
import { describe, it } from "vitest";
import { discoverPackDirectories, loadPack, SMALL_PACKS } from "./pack-source.js";
import { ResourceLedger } from "./runtime.js";
import { checkScenarios } from "./scenarios.js";

/**
 * Long-run suite (pnpm test:long-run): workerd parity for every committed pack that the per-PR
 * conformance suite runs in Node only. Each scenario runs once, in workerd, against its golden; the
 * per-PR suite matched the same golden in Node, so equal bytes here are Node/workerd parity.
 */
const directories = discoverPackDirectories().filter(
  (directory) => !SMALL_PACKS.includes(basename(directory)),
);
const RUNTIME_TIMEOUT = 240000;
// Decision: three workerd sessions on the 4-core Qualification runner, one core left to the rest of
// the run. The longest scenario (months-fast-forward) is about a third of the pack's workerd time,
// so a fourth session would not shorten the run.
const WORKERS_SESSIONS = 3;

describe("pack conformance", () => {
  for (const directory of directories) {
    describe(`pack ${basename(directory)}`, () => {
      it(
        "runs every scenario in workerd and matches the golden Node matches per PR",
        async () => {
          await checkScenarios(await loadPack(directory), new ResourceLedger(), {
            node: false,
            workersSessions: WORKERS_SESSIONS,
          });
        },
        RUNTIME_TIMEOUT,
      );
    });
  }
});
