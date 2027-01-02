// Standalone qualification evidence for #3614. Outside the pull request suite.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { label } from "../database-work.mjs";
import { databaseRuns, regressions } from "../test-timings.mjs";
import { assembleTimings, initializeTimings } from "../test-timings-artifact.mjs";
import { expectedShares, nightlyTrips, pairedRuns } from "./nightly-trips.mjs";

const directory = mkdtempSync(path.join(tmpdir(), "database-trips-"));
try {
  const row = (name, trips, kind = "player", test = "talk") => ({ test, kind, name, trips });
  const report = (work) => ({
    complete: true,
    versions: {},
    files: [{ file: "world", seconds: 1, result: "passed", work }],
  });
  const before = report([
    row("turn", 4, "worker"),
    row("join", 10),
    row("removed", 7),
    row("turn", 20, "worker", "other"),
  ]);
  const after = report([
    row("turn", 5, "worker"),
    row("new", 11),
    row("below", 9),
    row("equal", 10),
  ]);
  const source = path.join(directory, "before.json");
  const target = path.join(directory, "timings.json");
  writeFileSync(source, JSON.stringify(before));
  writeFileSync(target, JSON.stringify(after));
  const compare = () =>
    spawnSync(process.execPath, ["scripts/test-timings.mjs", source, target], { encoding: "utf8" });
  const failed = compare();
  assert.equal(failed.status, 1);
  assert.deepEqual(failed.stderr.trim().split("\n"), [
    "world > talk > player new: new, previous player maximum 10 trips (0.40 s) -> 11 trips (0.44 s)",
    "world > talk > worker turn: 4 trips (0.16 s) -> 5 trips (0.20 s)",
  ]);
  const baseline = path.join(directory, "passing.json");
  writeFileSync(baseline, JSON.stringify(databaseRuns([before])));
  const output = path.join(directory, "next.json");
  const shares = expectedShares(
    readFileSync(".github/workflows/qualification.yml", "utf8"),
    ["lane"],
    "42",
    "2",
  );
  const inputs = path.join(directory, "inputs");
  const publish = () => nightlyTrips(inputs, output, baseline, shares);
  const upload = (folder, artifact) => {
    const dir = path.join(inputs, folder);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "timings.json"), JSON.stringify(artifact));
  };
  upload(shares[0], after);
  await assert.rejects(publish(), /Missing test-timings-tier1-42-2-2/);
  for (const prefix of ["", "repeat-"])
    for (const share of shares) upload(prefix + share, share === shares[0] ? after : report([]));
  await assert.rejects(publish(), (error) => error.message === failed.stderr.trim());
  after.files[0].work.splice(0, 2);
  writeFileSync(target, JSON.stringify(after));
  assert.equal(compare().status, 0);
  upload(shares[0], after);
  upload("repeat-" + shares[0], after);
  await publish();
  assert.equal(JSON.parse(readFileSync(output)).length, 2);
  console.log(
    "One extra trip and a new worst player call fail. Removal, ties and shorter new calls pass.",
  );
  const parallel = (trips, flights) => [
    { ...row("wake", trips, "worker"), file: "world", flights },
  ];
  const steady = (trips) => pairedRuns(parallel(trips, 4), parallel(trips, 4));
  assert.deepEqual(regressions(steady(2), steady(3)), [
    "world > talk > worker wake: 2 trips (0.08 s) -> 3 trips (0.12 s)",
  ]);
  assert.equal(regressions(parallel(2, 4), parallel(3, 5)).length, 1);
  assert.deepEqual(
    regressions(parallel(234, 240), pairedRuns(parallel(234, 240), parallel(236, 242))),
    [],
  );
  const varied = pairedRuns(parallel(234, 240), parallel(236, 240));
  assert.deepEqual(regressions(parallel(234, 240), varied), []);
  assert.equal(regressions(varied, pairedRuns(parallel(237, 240), parallel(238, 240))).length, 1);
  if (process.argv.includes("--repeat")) {
    const samples = [];
    for (const run of ["first", "second"]) {
      const dir = path.join(directory, run);
      await initializeTimings(dir);
      for (const args of [
        [
          "--filter",
          "@clockgrove/testkit",
          "run",
          "test",
          "../../tests/infra/database-copy.postgres.test.mjs",
          "../../tests/infra/schema-upgrade.postgres.test.mjs",
        ],
        [
          "run",
          "test:runtime",
          "--maxWorkers=2",
          ...["talk-wire", "deployed-start", "perceptions"].map(
            (name) => `apps/runtime/test/${name}.journey.postgres.test.ts`,
          ),
        ],
      ]) {
        const result = spawnSync("pnpm", args, {
          stdio: "inherit",
          env: {
            ...process.env,
            CLOCKGROVE_TEST_TIMINGS_DIR: dir,
          },
        });
        assert.equal(result.status, 0, args.join(" "));
      }
      const artifact = await assembleTimings(dir);
      assert(artifact.complete && !artifact.errors);
      const rows = databaseRuns([artifact]);
      for (const name of [
        "play_act",
        "psql schema",
        "psql upgrade",
        "pg_dump database schema",
        "pg_dump database snapshot",
        "psql database restore",
      ])
        assert(
          rows.some((row) => row.name === name && row.trips > 0 && row.test !== "setup"),
          name,
        );
      assert(
        rows.some((row) => row.file.includes("perceptions.journey") && row.kind === "worker"),
        "native child work",
      );
      samples.push(rows);
    }
    pairedRuns(...samples);
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
