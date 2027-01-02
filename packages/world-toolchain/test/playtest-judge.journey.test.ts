// Records in ./judge-records were made by hand, no model ran. set/ is a two-player shared
// Claude Code group playtest in the shape group playtest writes: the players meet in the hall,
// one greets and the other answers. answers.json holds each judge's answer on each seed and
// player as the full @ai-sdk/gateway language-model response body; replay.mjs, preloaded into
// the installed CLI, serves them in place of the gateway. Player 1's answers are found by the stay
// part of its goal and player 2's by the line telling in which calls player 1 saw them, so a
// transcript without either gets none.
// Player 2's google answer quotes a wave that is not in its transcript; xai's tie-break on player
// 2 reports no cost; xai's answer on the consistent seed quotes a wave on an unscored encounter.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";
import { installToolchain } from "./installed-runtime.js";

const setId = "3c9e2f4a-6b1d-4e8a-9f27-5d0c8b7a1e63";
const [A, B, C] = ["openai/gpt-5.5", "google/gemini-3-pro", "xai/grok-5"] as const;
const ALL = "consistent,responsive,reachable,encounters,interesting";
const uncalibrated = (id: string) =>
  `Refused: ${id} has no seeded-set report for rubric v1. Run clockgrove world playtest judge --seeded --judge ${id} first.`;
const seededLines = {
  [A]: [
    `Judge ${A}: caught 5/5 (consistent, responsive, reachable, encounters, interesting), missed none`,
    `Cost ${A}: $0.015000, 5 calls, 5000 input + 1000 output tokens`,
  ],
  [B]: [
    `Judge ${B}: caught 4/5 (consistent, responsive, reachable, interesting), missed encounters`,
    `Cost ${B}: $0.006000, 5 calls, 5500 input + 900 output tokens`,
  ],
  [C]: [
    `Judge ${C}: caught 3/5 (consistent, reachable, encounters), missed responsive, interesting`,
    `Cost ${C}: $0.012000, 5 calls, 4750 input + 600 output tokens`,
  ],
};
const P1 = "persona-guest-7f3c";
const P2 = "persona-guest-b21e";
const gallery = '"Charts of the coast cover the walls."';
const hall = '"A round hall of whitewashed stone."';
const stair = '"A spiral stair climbs north to the chart gallery."';

it("judges a group playtest set only with calibrated judges of other families, rejecting a false quote and breaking ties", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "playtest-judge-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  await installToolchain(cwd);
  const records = join(import.meta.dirname, "judge-records");
  await cp(join(records, "set"), join(cwd, "playtests", setId), { recursive: true });
  const log = join(cwd, "requests.log");
  const requests = () => readFile(log, "utf8").catch(() => "");
  const judge = async (...args: string[]) => {
    const result = await promisify(execFile)(
      process.execPath,
      [
        "--import",
        pathToFileURL(join(records, "replay.mjs")).href,
        "node_modules/.bin/clockgrove",
        ...["world", "playtest", "judge", ...args],
      ],
      {
        cwd,
        env: {
          ...process.env,
          VERCEL_AI_GATEWAY_API_KEY: randomUUID(),
          JUDGE_REPLAY: join(records, "answers.json"),
          JUDGE_REPLAY_LOG: log,
        },
      },
    ).catch((error) => error);
    return { code: result.code ?? 0, stdout: result.stdout, stderr: result.stderr };
  };
  const onSet = [setId, "--judge", A, "--judge", B, "--tie-break", C];

  expect(await judge(...onSet)).toEqual({
    code: 2,
    stdout: "",
    stderr: `${[A, B, C].map(uncalibrated).join("\n")}\n`,
  });
  expect(
    await judge(setId, "--judge", "anthropic/claude-opus-5.5", "--judge", B, "--tie-break", C),
  ).toEqual({
    code: 2,
    stdout: "",
    stderr:
      "Refused: anthropic/claude-opus-5.5 is from the players' family (anthropic, app claude-code).\n",
  });
  expect(await requests()).toBe("");

  expect(await judge("--seeded", "--judge", A, "--judge", B, "--judge", C)).toEqual({
    code: 0,
    stdout: `${[...seededLines[A], ...seededLines[B], ...seededLines[C]].join("\n")}\n`,
    stderr: "",
  });
  expect(await requests()).toBe([A, B, C].map((id) => `${id} ${ALL}\n`.repeat(5)).join(""));
  const saved = join(cwd, "playtests", "judges", "xai", "grok-5.json");
  const report = JSON.parse(await readFile(saved, "utf8"));
  expect(report).toMatchObject({
    rubricVersion: 1,
    judge: C,
    missed: ["responsive", "interesting"],
  });
  expect(report.seeds[0].scores.encounters).toEqual({
    score: null,
    quote: "Wren waved from the stair.",
    reason: expect.any(String),
    rejected: "quote not in transcript",
  });

  await writeFile(saved, JSON.stringify({ ...report, rubricVersion: 0 }));
  expect(await judge(...onSet)).toEqual({ code: 2, stdout: "", stderr: `${uncalibrated(C)}\n` });
  // A's report copied to C's path, or one missing a seed's result, calibrates nobody.
  const ofA = await readFile(join(cwd, "playtests", "judges", "openai", "gpt-5.5.json"), "utf8");
  await writeFile(saved, ofA);
  expect(await judge(...onSet)).toEqual({ code: 2, stdout: "", stderr: `${uncalibrated(C)}\n` });
  await writeFile(saved, JSON.stringify({ ...report, seeds: report.seeds.slice(1) }));
  expect(await judge(...onSet)).toEqual({ code: 2, stdout: "", stderr: `${uncalibrated(C)}\n` });
  // Seeds holding only flaw names, all listed as missed, or a `caught` its scores contradict.
  const flaws = report.seeds.map((seed: { flaw: string }) => seed.flaw);
  const flawOnly = { ...report, seeds: flaws.map((flaw: string) => ({ flaw })) };
  await writeFile(saved, JSON.stringify({ ...flawOnly, caught: [], missed: flaws }));
  expect(await judge(...onSet)).toEqual({ code: 2, stdout: "", stderr: `${uncalibrated(C)}\n` });
  const flipped = report.seeds.map((seed: { caught: boolean }, index: number) =>
    index === 0 ? { ...seed, caught: !seed.caught } : seed,
  );
  const listed = (caught: boolean) =>
    flipped
      .filter((seed: { caught: boolean }) => seed.caught === caught)
      .map((seed: { flaw: string }) => seed.flaw);
  await writeFile(
    saved,
    JSON.stringify({ ...report, seeds: flipped, caught: listed(true), missed: listed(false) }),
  );
  expect(await judge(...onSet)).toEqual({ code: 2, stdout: "", stderr: `${uncalibrated(C)}\n` });
  // A scored item without its quote, which calibration would have written as rejected.
  const unquoted = report.seeds.map((seed: { flaw: string; scores: { consistent: object } }) =>
    seed.flaw === "consistent"
      ? {
          ...seed,
          scores: { ...seed.scores, consistent: { ...seed.scores.consistent, quote: null } },
        }
      : seed,
  );
  await writeFile(saved, JSON.stringify({ ...report, seeds: unquoted }));
  expect(await judge(...onSet)).toEqual({ code: 2, stdout: "", stderr: `${uncalibrated(C)}\n` });
  expect(await requests()).toBe([A, B, C].map((id) => `${id} ${ALL}\n`.repeat(5)).join(""));
  // C's call ledger still holds its 5 answers on the unchanged seeds, so none is asked again.
  expect(await judge("--seeded", "--judge", C)).toEqual({
    code: 0,
    stdout: `${[...seededLines[C], "Reused 5 saved answers."].join("\n")}\n`,
    stderr: "",
  });
  await writeFile(log, "");

  const judged = await judge(...onSet);
  expect(judged.stderr).toBe("");
  expect(judged.stdout.split("\n")).toEqual([
    "Rubric v1: consistent, responsive, reachable, encounters, interesting",
    `Judges: A ${A}, B ${B}, tie-break C ${C}`,
    `Player 1 consistent: A 5 ${stair} | B 4 ${gallery} → 4.5`,
    'Player 1 responsive: A 5 "Hello! Yes, after you." | B 5 "Hello! Yes, after you." → 5',
    `Player 1 reachable: A 5 ${gallery} | B 5 "climbs north to the chart gallery" → 5`,
    `Player 1 encounters: A 4 "${P1} said: Hello there, are you climbing too?" | B 2 "Hello there, are you climbing too?" | disagreement, tie-break C 4 "Hello! Yes, after you." → 4`,
    `Player 1 interesting: A 3 ${hall} | B 3 ${hall} → 3`,
    `Player 2 consistent: A 5 ${gallery} | B 5 ${hall} → 5`,
    'Player 2 responsive: A 4 "Hello there, are you climbing too?" | B 4 "Hello there, are you climbing too?" → 4',
    `Player 2 reachable: A 5 ${gallery} | B 5 ${stair} → 5`,
    `Player 2 encounters: A 5 "${P2} said: Hello! Yes, after you." | B rejected (quote not in transcript) | disagreement, tie-break C 5 "Hello there, are you climbing too?" → 5`,
    `Player 2 interesting: A 3 ${hall} | B 4 ${gallery} → 3.5`,
    // Nine pairs both judges scored (player 2's rejected encounters left out), 6 agree:
    // A 5×5 4×2 3×2, B 5×4 4×3 3×1 2×1, so chance = 5·4+2·3+2·1 = 28 of 81;
    // kappa = (6·9 − 28) / (81 − 28) = 26/53 = 0.49.
    "Agreement (Cohen's kappa): 0.49",
    `Cost ${A}: $0.006000, 2 calls, 2000 input + 400 output tokens`,
    `Cost ${B}: $0.002400, 2 calls, 2200 input + 360 output tokens`,
    `Cost ${C}: at least $0.000800, 2 calls, 2000 input + 80 output tokens`,
    `Flaws caught by ${A}: consistent, responsive, reachable, encounters, interesting (5/5); missed: none`,
    `Flaws caught by ${B}: consistent, responsive, reachable, interesting (4/5); missed: encounters`,
    `Flaws caught by ${C}: consistent, reachable, encounters (3/5); missed: responsive, interesting`,
    "",
  ]);
  expect(judged.code).toBe(0);
  expect(await requests()).toBe(`${A} ${ALL}\n${B} ${ALL}\n${C} encounters\n`.repeat(2));
  const folder = join(cwd, "playtests", setId);
  const total = (input: number, output: number, cost: number, unknown = 0) => ({
    calls: 2,
    knownCostMicrousd: cost,
    unknownCalls: unknown,
    inputTokens: input,
    outputTokens: output,
  });
  const after = JSON.parse(await readFile(join(folder, "report.json"), "utf8"));
  expect(after.judges).toEqual([
    total(2000, 400, 6000),
    total(2200, 360, 2400),
    total(2000, 80, 800, 1),
  ]);
  expect(after.players.map((p: { personaId: string }) => p.personaId)).toEqual([P1, P2]);
  const judgement = JSON.parse(await readFile(join(folder, "judgement.json"), "utf8"));
  expect(judgement).toMatchObject({ rubricVersion: 1, setId, judges: [A, B], tieBreak: C });
  expect(judgement.kappa).toBeCloseTo(26 / 53, 12);
  expect(judgement.players[1].dimensions.encounters).toEqual({
    A: { score: 5, quote: `${P2} said: Hello! Yes, after you.`, reason: expect.any(String) },
    B: {
      score: 4,
      quote: `${P1} waved from the stair.`,
      reason: expect.any(String),
      rejected: "quote not in transcript",
    },
    C: { score: 5, quote: "Hello there, are you climbing too?", reason: expect.any(String) },
    disputed: true,
    final: 5,
  });
  expect(judgement.players[0].dimensions.encounters).toMatchObject({ disputed: true, final: 4 });

  // A run leaves no lock behind; while one exists, the command refuses before any gateway request.
  const lock = join(folder, ".judgement.lock");
  await expect(readFile(lock)).rejects.toMatchObject({ code: "ENOENT" });
  const kept = await Promise.all(
    ["judgement.json", "report.json"].map((name) => readFile(join(folder, name), "utf8")),
  );
  await writeFile(log, "");
  await writeFile(lock, "");
  expect(await judge(...onSet)).toMatchObject({
    code: 2,
    stdout: "",
    stderr: `Refused: playtests/${setId}/.judgement.lock exists, so another judge command may be running on this set. Delete it if no other judge command is running on that set.\n`,
  });
  expect(await requests()).toBe("");
  expect(
    await Promise.all(
      ["judgement.json", "report.json"].map((name) => readFile(join(folder, name), "utf8")),
    ),
  ).toEqual(kept);
  await rm(lock);

  // A read-only report.json is replaced whole beside its judgement, never left behind it.
  await chmod(join(folder, "report.json"), 0o444);
  expect(await judge(...onSet)).toMatchObject({ code: 0, stderr: "" });
  expect(JSON.parse(await readFile(join(folder, "report.json"), "utf8")).judges).toEqual(
    after.judges,
  );
  // A judgement that cannot be saved leaves the previous judgement and report as they were.
  const before = await Promise.all(
    ["judgement.json", "report.json"].map((name) => readFile(join(folder, name), "utf8")),
  );
  await chmod(folder, 0o555);
  onTestFinished(() => chmod(folder, 0o755));
  expect(await judge(...onSet)).toMatchObject({
    code: 1,
    stdout: "",
    stderr: "Could not save the judgement.\n",
  });
  expect(
    await Promise.all(
      ["judgement.json", "report.json"].map((name) => readFile(join(folder, name), "utf8")),
    ),
  ).toEqual(before);
});
