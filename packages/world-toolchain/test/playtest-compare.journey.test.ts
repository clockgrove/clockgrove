// Records in ./playtest-records were made by a deterministic scripted route player (no model) on
// the cave fixture pack. before/: 3 runs, all won (score 1/1, 5 act calls). after/: 3 runs on a
// copy with the `hut` exit removed from cave.mouth in policies/visitors.json (none won; call 6
// `act move hut` refused no-exit, then deposit refused policy-denied), plus run 1affde93-… whose
// agent never played.
import { execFile } from "node:child_process";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";
import { installToolchain } from "./installed-runtime.js";

const setId = "ed4f4cb3-f2ab-4de8-ba13-ce65c57b4202";
const worse = [
  "Measure\tBefore\tAfter\tJudgement",
  "win rate\t1.00 (3/3)\t0.00 (0/3)\tworse",
  "action calls to a win\t5.00 (n=3)\t-\ttoo few repeats",
  "score reached\t1.00 (n=3)\t0.00 (n=3)\tworse",
  "refused share\t0.00 (n=3)\t0.40 (n=3)\tworse",
  "refused no-exit\t0.00 (n=3)\t1.00 (n=3)\tworse",
  "refused policy-denied\t0.00 (n=3)\t1.00 (n=3)\tworse",
  "repeated calls that changed nothing\t0.00 (n=3)\t0.00 (n=3)\twithin noise",
  "never played before: none",
  "never played after: 1affde93-3d91-4e4e-8eeb-273cc05bc418",
  "scores reached before: 0: 3, 1: 3",
  "scores reached after: 0: 3, 1: 0",
];

it("judges a set against itself within noise and a removed exit as worse, naming the failing call", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "playtest-compare-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  await installToolchain(cwd);
  const records = join(import.meta.dirname, "playtest-records");
  await cp(join(records, "before"), join(cwd, "playtests"), { recursive: true });
  await cp(join(records, "before"), join(cwd, "before"), { recursive: true });
  await cp(join(records, "after"), join(cwd, "after"), { recursive: true });
  const compare = (a: string, b: string) =>
    promisify(execFile)(
      process.execPath,
      ["node_modules/.bin/clockgrove", "world", "playtest", "compare", a, b],
      { cwd },
    );

  const same = (await compare(setId, setId)).stdout;
  const rows = same.split("\n").filter((line) => line.split("\t").length === 4);
  expect(rows.filter((row) => !row.startsWith("Measure")).map((row) => row.split("\t")[3])).toEqual(
    Array(10).fill("within noise"),
  );
  expect(same).not.toMatch(/improved|worse|too few/);

  expect((await compare("before", "after")).stdout).toBe(
    [
      "Case fixture.expedition claude-code: before 3 runs, after 4 runs",
      ...worse,
      'went wrong: run 301b7233-502d-4517-aae9-5254176758bc call 6 act {"gameId":"a4aa66a4-85c2-4079-b0f6-0038a734355a","token":"[redacted]","action":{"kind":"move","exit":"hut"}} refused no-exit',
      "",
      "Case overall: before 3 runs, after 4 runs",
      ...worse,
      "",
      "Scope\tAgent\tTokens\tWorld\tTokens\tJudges\tTokens\tTotal\tTokens",
      "before before\t$0.370371\t57\t$0.000000\t0\t$0.000000\t0\t$0.370371\t57",
      "after after\tat least $0.370371\tat least 57\tunknown\tunknown\t$0.000000\t0\tat least $0.370371\tat least 57",
      "",
    ].join("\n"),
  );
});
