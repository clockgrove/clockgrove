import { mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { outputsDirectory, packOutputsDirectory } from "../../cli/reference.js";
import { decodeCanonicalBytes } from "../../src/canonical-decode.js";
import { checkExternalPack } from "./external.js";
import { FIXTURE_SCENARIO, writeFixturePack } from "./fixture-pack.js";

const TIMEOUT = 240000;
const temporary: string[] = [];

afterEach(async () => {
  for (const directory of temporary.splice(0))
    await rm(directory, { recursive: true, force: true });
});

const tieRecord = {
  call: 0,
  kind: "decision-point",
  decision: {
    schemaVersion: 1,
    requestId: "planning_145d4e8f43cdbc44",
    objectId: "sec.child",
    simulationTime: 100000n,
    commandId: "commandid_ad681966c047f1c1",
    pointId: "hall.tie",
    menu: [
      "stay:",
      "seek-food:sec.crate",
      "seek-food:sec.crate-twin",
      "seek-water:sec.pond",
      "seek-shelter:sec.shed",
    ],
    fallback: "seek-food:sec.crate",
    answer: "no-model",
    choice: "seek-food:sec.crate",
  },
  randomDraws: [],
  scriptedRefs: [],
};

describe("decision points under pack check", () => {
  it(
    "records a reached declared-ambiguity point on an exact tie with no model and applies the fallback, in Node and workerd",
    async () => {
      const root = await realpath(await mkdtemp(join(tmpdir(), "clockgrove-decision-point-")));
      temporary.push(root);
      const directory = await writeFixturePack(root, "tie-pack", {
        bare: true,
        decisionPoint: true,
        assertions: [
          {
            kind: "path",
            id: "tie-point",
            run: "main",
            path: ["decisions", 1],
            operator: "eq",
            value: tieRecord,
          },
        ],
      });
      temporary.push(packOutputsDirectory(directory));

      // Pack check: assertions hold and the output matches the golden, byte for byte in both runtimes.
      const reports = await checkExternalPack(directory);
      expect(reports.map((report) => report.runtime)).toEqual([
        expect.stringMatching(/^node\//u),
        "Cloudflare-Workers (workerd)",
      ]);
      expect(reports[0]!.bundleHash).toBe(reports[1]!.bundleHash);

      const kept = outputsDirectory(directory, FIXTURE_SCENARIO);
      const [file] = await readdir(kept);
      const decoded = decodeCanonicalBytes(await readFile(join(kept, file!)));
      if (!decoded.ok) throw new Error("kept output does not decode");
      const main = (decoded.value as { runs: { name: string; decisions: any[] }[] }).runs.find(
        (run) => run.name === "main",
      )!;
      expect(main.decisions.map((entry) => entry.kind)).not.toContain("planning-request");
      expect(main.decisions[0].decision.selectedAction).toEqual({
        kind: "seek-food",
        targetObjectId: "sec.crate",
      });
    },
    TIMEOUT,
  );
});
