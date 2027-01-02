// Records in ./playtest-records were made by a deterministic scripted route player (no model) on
// the cave fixture pack. before/: 3 runs, all won (score 1/1, 5 act calls). after/: 3 runs on a
// copy with the `hut` exit removed from cave.mouth in policies/visitors.json (none won; call 6
// `act move hut` refused no-exit, then deposit refused policy-denied), plus run 1affde93-… whose
// agent never played.
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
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
  "refused share\t0.00 (0/15)\t0.40 (6/15)\tworse",
  "refused no-exit\t0.00 (n=3)\t1.00 (n=3)\tworse",
  "refused policy-denied\t0.00 (n=3)\t1.00 (n=3)\tworse",
  "repeated calls that changed nothing\t0.00 (n=3)\t0.00 (n=3)\twithin noise",
  "never played before: none",
  "never played after: 1affde93-3d91-4e4e-8eeb-273cc05bc418",
  "scores reached before: 0-1: 3",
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

type Call = { name?: string; input?: { action?: { exit?: string } }; answer?: unknown };
type Run = { calls: Call[]; [field: string]: unknown };

it("counts acts to the first win, pools refusals, matches cases and names the new refusal", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "playtest-compare-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  await installToolchain(cwd);
  const records = join(import.meta.dirname, "playtest-records");
  const read = async (side: string) =>
    Promise.all(
      (await readdir(join(records, side))).map(async (file) =>
        JSON.parse(await readFile(join(records, side, file), "utf8")),
      ),
    ) as Promise<Run[]>;
  const [before, after] = [
    await read("before"),
    (await read("after")).filter((r) => r.calls.length),
  ];
  const [first] = before;
  const template = after[0]?.calls[5];
  if (!first || !template) throw new Error("missing records");
  const refused = (exit: string): Call => {
    const call = structuredClone(template);
    if (call.input?.action) call.input.action.exit = exit;
    return call;
  };
  const detour = (run: Run) => {
    run.calls.splice(
      run.calls.findIndex((c) => c.input?.action?.exit === "hut"),
      0,
      refused("cellar"),
    );
    return run;
  };
  const write = async (set: string, runs: Run[]) => {
    await mkdir(join(cwd, set));
    for (const [n, run] of runs.entries())
      await writeFile(
        join(cwd, set, `${n}.json`),
        JSON.stringify({ ...run, runId: `${set}-${n}` }),
      );
  };
  const doorstep = (run: Run) => {
    run.calls.splice(2, 0, refused("hut"));
    return run;
  };
  await write(
    "hb",
    before.map((run) => doorstep(detour(structuredClone(run)))),
  );
  await write(
    "ha",
    after.map((run) => doorstep(detour(structuredClone(run)))),
  );
  const denied = after[0]?.calls[6];
  if (!denied) throw new Error("missing records");
  const recovered = (run: Run) => {
    const at = run.calls.findIndex((c) => c.input?.action?.exit === "hut");
    run.calls.splice(at, 0, structuredClone(template), structuredClone(denied));
    return run;
  };
  await write(
    "cover",
    before.map((run) => recovered(detour(structuredClone(run)))),
  );
  const failedStart = {
    ...first,
    won: false,
    calls: [{ name: "start_game", input: {}, answer: null }],
  };
  await write("b", [
    ...before.map((run) =>
      detour({ ...structuredClone(run), calls: [...run.calls, refused("attic")] }),
    ),
    failedStart,
    { ...first, maximumScore: 4294967296 },
  ]);
  await write(
    "a",
    after.map((run) => detour(structuredClone(run))),
  );
  const inCase = (run: Run, id: string) => ({ ...run, pack: { id } });
  await write("mixB", [
    ...before.map((r) => inCase(r, "w")),
    ...[...after, ...after].map((r) => inCase(r, "l")),
  ]);
  await write("mixA", [
    ...[...before, ...before].map((r) => inCase(r, "w")),
    ...after.map((r) => inCase(r, "l")),
  ]);
  const compare = async (a: string, b: string) =>
    (
      await promisify(execFile)(
        process.execPath,
        ["node_modules/.bin/clockgrove", "world", "playtest", "compare", a, b],
        { cwd },
      )
    ).stdout;

  const livingAct = { name: "play_act" };
  const games = (you: boolean) => ({
    name: "play_games",
    answer: { ended: [{ players: [{ you, result: "win" }] }] },
  });
  const route = [games(false), { ...games(true), error: true }, livingAct, games(true)];
  await write(
    "win",
    before.map(() => ({ won: true, actions: 1, calls: route })),
  );
  await write(
    "continued",
    before.map(() => ({ won: true, actions: 2, calls: [...route, livingAct, games(true)] })),
  );
  const living = await compare("win", "continued");
  expect(living).toContain("action calls to a win\t1.00 (n=3)\t1.00 (n=3)\twithin noise");
  expect(living).toContain("refused share\t0.00 (0/3)\t0.00 (0/6)");

  // The same refused move written with its fields in another order is the same attempt.
  const flipped = (exit: string): Call => {
    const call = refused(exit);
    const { kind, ...rest } = (call.input?.action ?? {}) as { kind?: string };
    if (call.input) call.input.action = { ...rest, kind } as { exit?: string };
    return call;
  };
  const twice = (first: Call, second: Call) => (run: Run) => {
    const at = run.calls.findIndex((c) => c.input?.action?.exit === "hut");
    run.calls.splice(at, 0, first, second);
    return run;
  };
  await write(
    "a2",
    after.map((run) => twice(refused("cellar"), refused("cellar"))(structuredClone(run))),
  );
  await write(
    "ar",
    after.map((run) => twice(flipped("cellar"), refused("cellar"))(structuredClone(run))),
  );
  const order = await compare("a2", "ar");
  expect(order).toMatch(/repeated calls that changed nothing\t(\S+ \(n=3\))\t\1\t/);
  expect(await compare("b", "ar")).toMatch(
    /went wrong: run ar-0 call 8 act \{[^\n]*"exit":"hut"\}\} refused no-exit/,
  );
  // The judged change in refused share is the pooled one shown, its noise from the repeats.
  const [start] = first.calls;
  const act = first.calls.find((c) => c.name === "act");
  if (!start || !act) throw new Error("missing records");
  const acting = (calls: Call[]) => ({ ...first, calls: [start, ...calls, act] });
  const many = Array.from({ length: 14 }, (_, n) => refused(`room${n}`));
  await write(
    "sb",
    Array.from({ length: 6 }, () => acting([refused("x")])),
  );
  await write("sa", [...Array.from({ length: 5 }, () => acting([])), acting(many)]);
  expect(await compare("sb", "sa")).toContain(
    "refused share\t0.50 (6/12)\t0.70 (14/20)\twithin noise",
  );
  const out = await compare("b", "a");
  expect(out).toContain("win rate\t1.00 (4/4)\t0.00 (0/3)\tworse");
  expect(out).toContain("action calls to a win\t5.75 (n=4)\t-\ttoo few repeats");
  expect(out).toContain("refused share\t0.23 (6/26)\t0.50 (9/18)\tworse");
  expect(out).toContain("never played before: b-3\n");
  expect(out).toContain("scores reached before: 0-1: 4, 2-4294967296: 0");
  expect(out).toMatch(/went wrong: run a-0 call 7 act \{[^\n]*"exit":"hut"\}\} refused no-exit/);
  // Both sets are refused `hut` in the hut room; only after is refused it at the cave mouth.
  expect(await compare("hb", "ha")).toMatch(
    /went wrong: run ha-0 call 8 act \{[^\n]*"exit":"hut"\}\} refused no-exit/,
  );
  // Every refusal of a was refused before too, so none is blamed.
  expect(await compare("cover", "a")).toMatch(
    /went wrong: run a-0: no new refusal explains the change; last call 8 act \{[^\n]*"kind":"deposit"/,
  );
  const mixed = (await compare("mixB", "mixA")).split("Case overall")[1];
  expect(mixed).toContain("win rate\t0.33 (3/9)\t0.67 (6/9)\twithin noise");
});
