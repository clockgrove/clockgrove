// test-tier: 1
// test-seconds: 50
// test-claim: The local fixture Worker replays the Wave 8 scenarios against their golden hashes
//   without staging credit.
// test-reason: Real PostgreSQL and Worker startup plus the long-horizon and differential replays.

import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

it("replays the Wave 8 goldens through the fixture Worker without awarding staging credit", async () => {
  const env = { ...process.env };
  delete env.CLOCKGROVE_CLOUD_ENVIRONMENT;
  const candidate = "a".repeat(40);
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { wave8ScenarioReplays } from "./scripts/ci/wave8-scenarios.mjs";
    console.log(JSON.stringify(await wave8ScenarioReplays({candidate:"${candidate}",deploy:null})));
    `,
    ],
    { cwd: path.resolve(import.meta.dirname, "../../.."), env },
  );
  const result = JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
  expect(result).toMatchObject({
    name: "scenario-replays",
    candidate,
    deploy: null,
    status: "hosted only",
    version: "hosted only",
    assertions: 195,
    ids: [
      "favorite-snack-house",
      "rain-shelter-comfort",
      "food-decay-and-conservation",
      "cedar-growth",
      "birth-and-parentage",
      "social-learning",
      "death-and-successor",
      "months-fast-forward",
      "differential-perception",
      "non-raccoon-conformance",
    ],
    primary: [
      { assertions: 19 },
      { assertions: 17 },
      { assertions: 19 },
      { assertions: 28 },
      { assertions: 13 },
      { assertions: 18 },
      { assertions: 23 },
      { assertions: 24 },
      { assertions: 17 },
      { scenario: "neutral-conformance", assertions: 17 },
    ],
    additional: [
      { scenario: "mirror-room-traces", assertions: 15 },
      { scenario: "weathered-rock", assertions: 14 },
    ],
  });
}, 60_000);
