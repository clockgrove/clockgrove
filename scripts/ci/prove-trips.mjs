// Standalone qualification evidence for #3614. Outside the pull request suite.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { label } from "../database-work.mjs";
import { databaseRuns } from "../test-timings.mjs";
import { assembleTimings, initializeTimings } from "../test-timings-artifact.mjs";
import { nightlyTrips } from "./nightly-trips.mjs";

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
  await assert.rejects(
    nightlyTrips(directory, output, baseline),
    (error) => error.message === failed.stderr.trim(),
  );
  after.files[0].work.splice(0, 2);
  writeFileSync(target, JSON.stringify(after));
  assert.equal(compare().status, 0);
  await nightlyTrips(directory, output, baseline);
  assert.equal(JSON.parse(readFileSync(output)).length, 2);
  console.log(
    "One extra trip and a new worst player call fail. Removal, ties and shorter new calls pass.",
  );
  if (process.argv.includes("--repeat")) {
    const observations = new Map();
    for (const transport of ["socket", "loopback"]) {
      const dir = path.join(directory, transport);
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
        ["run", "test:runtime", "apps/runtime/test/talk-wire.journey.postgres.test.ts"],
      ]) {
        const result = spawnSync("pnpm", args, {
          stdio: "inherit",
          env: {
            ...process.env,
            CLOCKGROVE_TEST_DB_TRANSPORT: transport,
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
      for (const row of rows) {
        if (!observations.has(label(row))) observations.set(label(row), {});
        observations.get(label(row))[transport] = row.trips;
      }
    }
    for (const [name, { socket, loopback }] of observations)
      console.log(socket === loopback ? "steady" : "varies", socket, loopback, name);
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
