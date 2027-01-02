// Replays the hand-made records of playtest-judge.journey.test.ts, with failures injected by
// replay.mjs from JUDGE_REPLAY_FAIL. Recorded costs per call: A $0.003 (1000 + 200 tokens),
// B $0.0012 (1100 + 180), C $0.0024 (950 + 120) on a seed, and C (1000 + 40) $0.0008 on player
// 1's encounters and no cost on player 2's. An invalid answer reports $0.001 (500 + 50); a
// timed-out or unavailable try reports neither cost nor tokens.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";
import { installToolchain } from "./installed-runtime.js";

const setId = "3c9e2f4a-6b1d-4e8a-9f27-5d0c8b7a1e63";
const [A, B, C] = ["openai/gpt-5.5", "google/gemini-3-pro", "xai/grok-5"] as const;
const ALL = "consistent,responsive,reachable,encounters,interesting";
const gallery = '"Charts of the coast cover the walls."';
const hall = '"A round hall of whitewashed stone."';
const stair = '"A spiral stair climbs north to the chart gallery."';
const greeting = '"Hello there, are you climbing too?"';
const player2 = "Player 1: saw persona-guest-b21e in their calls 2, 4";
const player1Lines = [
  "Rubric v1: consistent, responsive, reachable, encounters, interesting",
  `Judges: A ${A}, B ${B}, tie-break C ${C}`,
  `Player 1 consistent: A 5 ${stair} | B 4 ${gallery} → 4.5`,
  'Player 1 responsive: A 5 "Hello! Yes, after you." | B 5 "Hello! Yes, after you." → 5',
  `Player 1 reachable: A 5 ${gallery} | B 5 "climbs north to the chart gallery" → 5`,
  `Player 1 encounters: A 4 "persona-guest-7f3c said: Hello there, are you climbing too?" | B 2 ${greeting} | disagreement, tie-break C 4 "Hello! Yes, after you." → 4`,
  `Player 1 interesting: A 3 ${hall} | B 3 ${hall} → 3`,
];
const flawLines = [
  `Flaws caught by ${A}: consistent, responsive, reachable, encounters, interesting (5/5); missed: none`,
  `Flaws caught by ${B}: consistent, responsive, reachable, interesting (4/5); missed: encounters`,
  `Flaws caught by ${C}: consistent, reachable, encounters (3/5); missed: responsive, interesting`,
];

it("retries failed judge calls, counts every try's cost, marks what still failed as missing and reuses saved answers on a rerun", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "playtest-judge-retry-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  await installToolchain(cwd);
  const records = join(import.meta.dirname, "judge-records");
  const folder = join(cwd, "playtests", setId);
  await cp(join(records, "set"), folder, { recursive: true });
  const log = join(cwd, "requests.log");
  // The requests since the last call, emptying the log.
  const requests = async () => {
    const text = await readFile(log, "utf8").catch(() => "");
    await writeFile(log, "");
    return text;
  };
  const judge = async (fail: object[], ...args: string[]) => {
    const failList = join(cwd, `fail-${randomUUID()}.json`);
    await writeFile(failList, JSON.stringify(fail));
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
          JUDGE_REPLAY_FAIL: failList,
        },
      },
    ).catch((error) => error);
    return { code: result.code ?? 0, stdout: result.stdout, stderr: result.stderr };
  };
  const onSet = [setId, "--judge", A, "--judge", B, "--tie-break", C];

  // A times out once on the consistent seed, B answers invalid JSON once on the responsive seed,
  // and the gateway never answers C on the encounters seed.
  const calibrating = [
    { model: A, items: ALL, transcript: "you never opened it", kind: "timeout", times: 1 },
    { model: B, items: ALL, transcript: "Learn the keeper's name", kind: "invalid", times: 1 },
    { model: C, items: ALL, transcript: "(persona ash)", kind: "unavailable", times: null },
  ];
  expect(await judge(calibrating, "--seeded", "--judge", A, "--judge", B, "--judge", C)).toEqual({
    code: 1,
    stdout: [
      `Judge ${A}: caught 5/5 (consistent, responsive, reachable, encounters, interesting), missed none`,
      // 5 × $0.003 and one timed-out try.
      `Cost ${A}: at least $0.015000, 6 calls, unknown input + unknown output tokens`,
      `Judge ${B}: caught 4/5 (consistent, responsive, reachable, interesting), missed encounters`,
      // 5 × $0.0012 + $0.001; 5 × 1100 + 500 and 5 × 180 + 50 tokens.
      `Cost ${B}: $0.007000, 6 calls, 6000 input + 950 output tokens`,
      `Judge ${C}: caught 2/5 (consistent, reachable), missed responsive, interesting, missing encounters (not admitted)`,
      // 4 × $0.0024 and three unavailable tries.
      `Cost ${C}: at least $0.009600, 7 calls, unknown input + unknown output tokens`,
      "",
    ].join("\n"),
    stderr: `Judge ${C} failed on the encounters seed after 3 tries: Service unavailable\n`,
  });
  expect(await requests()).toBe(
    [
      `${A} ${ALL} timeout\n`,
      `${A} ${ALL}\n`.repeat(5),
      `${B} ${ALL}\n`,
      `${B} ${ALL} invalid\n`,
      `${B} ${ALL}\n`.repeat(4),
      `${C} ${ALL}\n`.repeat(3),
      `${C} ${ALL} unavailable\n`.repeat(3),
      `${C} ${ALL}\n`,
    ].join(""),
  );

  // A judge missing a seed is not admitted.
  expect(await judge([], ...onSet)).toEqual({
    code: 2,
    stdout: "",
    stderr: `Refused: ${C} has no seeded-set report for rubric v1. Run clockgrove world playtest judge --seeded --judge ${C} first.\n`,
  });
  expect(await requests()).toBe("");

  // A line cut short by an interruption is ended before the next try is appended.
  const ledgerC = join(cwd, "playtests", "judges", "xai", "grok-5.calls.jsonl");
  await appendFile(ledgerC, '{"rubricVersion":1,"jud');
  const calibratedC = (reused: number) => ({
    code: 0,
    stdout: [
      `Judge ${C}: caught 3/5 (consistent, reachable, encounters), missed responsive, interesting`,
      `Cost ${C}: at least $0.012000, 8 calls, unknown input + unknown output tokens`,
      `Reused ${reused} saved answers.`,
      "",
    ].join("\n"),
    stderr: "",
  });
  expect(await judge([], "--seeded", "--judge", C)).toEqual(calibratedC(4));
  expect(await requests()).toBe(`${C} ${ALL}\n`);
  expect(await judge([], "--seeded", "--judge", C)).toEqual(calibratedC(5));
  expect(await requests()).toBe("");

  // A ledger that exists but cannot be read asks nothing; another calibration's lock refuses.
  await rename(ledgerC, `${ledgerC}.saved`);
  await mkdir(ledgerC);
  expect(await judge([], "--seeded", "--judge", C)).toEqual({
    code: 1,
    stdout: "",
    stderr: `Could not read the call ledger ${join("playtests", "judges", "xai", "grok-5.calls.jsonl")}.\n`,
  });
  await rm(ledgerC, { recursive: true });
  await rename(`${ledgerC}.saved`, ledgerC);
  const lock = join("playtests", "judges", ".judgement.lock");
  await writeFile(join(cwd, lock), "");
  expect(await judge([], "--seeded", "--judge", C)).toEqual({
    code: 2,
    stdout: "",
    stderr: `Refused: ${lock} exists, so another judge command may be running on the seeded set. Delete it if no other judge command is running on that seeded set.\n`,
  });
  await rm(join(cwd, lock));
  expect(await requests()).toBe("");

  const timingOut = [{ model: A, items: ALL, transcript: player2, kind: "timeout", times: null }];
  const partial = await judge(timingOut, ...onSet);
  expect(partial).toEqual({
    code: 1,
    stdout: [
      ...player1Lines,
      `Player 2 consistent: A missing | B 5 ${hall} → missing`,
      `Player 2 responsive: A missing | B 4 ${greeting} → missing`,
      `Player 2 reachable: A missing | B 5 ${stair} → missing`,
      "Player 2 encounters: A missing | B rejected (quote not in transcript) → missing",
      `Player 2 interesting: A missing | B 4 ${gallery} → missing`,
      // Player 1 only: A 5,5,5,4,3 and B 4,5,5,2,3 agree on 3 of 5; chance (3·2 + 1 + 1)/25,
      // so kappa = (15 − 8)/(25 − 8) = 7/17 = 0.41.
      "Agreement (Cohen's kappa): 0.41",
      `Cost ${A}: at least $0.003000, 4 calls, unknown input + unknown output tokens`,
      `Cost ${B}: $0.002400, 2 calls, 2200 input + 360 output tokens`,
      `Cost ${C}: $0.000800, 1 call, 1000 input + 40 output tokens`,
      ...flawLines,
      "",
    ].join("\n"),
    stderr: `Judge ${A} failed on player 2 (player-2.jsonl) after 3 tries: timed out after 30 s\n`,
  });
  expect(await requests()).toBe(
    `${A} ${ALL}\n${B} ${ALL}\n${C} encounters\n${`${A} ${ALL} timeout\n`.repeat(3)}${B} ${ALL}\n`,
  );
  const judgement = JSON.parse(await readFile(join(folder, "judgement.json"), "utf8"));
  expect(judgement.failures).toEqual([
    { judge: A, player: 2, transcript: "player-2.jsonl", reason: "timed out after 30 s" },
  ]);
  expect(judgement.kappa).toBeCloseTo(7 / 17, 12);
  expect(judgement.players[1].dimensions.consistent).toEqual({
    A: null,
    B: { score: 5, quote: "A round hall of whitewashed stone.", reason: expect.any(String) },
    C: null,
    disputed: false,
    final: null,
    missing: true,
  });
  expect(JSON.parse(await readFile(join(folder, "report.json"), "utf8")).judges[0]).toEqual({
    calls: 4,
    knownCostMicrousd: 3000,
    unknownCalls: 3,
    inputTokens: null,
    outputTokens: null,
  });

  expect(await judge([], ...onSet)).toEqual({
    code: 0,
    stdout: [
      ...player1Lines,
      `Player 2 consistent: A 5 ${gallery} | B 5 ${hall} → 5`,
      `Player 2 responsive: A 4 ${greeting} | B 4 ${greeting} → 4`,
      `Player 2 reachable: A 5 ${gallery} | B 5 ${stair} → 5`,
      `Player 2 encounters: A 5 "persona-guest-b21e said: Hello! Yes, after you." | B rejected (quote not in transcript) | disagreement, tie-break C 5 ${greeting} → 5`,
      `Player 2 interesting: A 3 ${hall} | B 4 ${gallery} → 3.5`,
      "Agreement (Cohen's kappa): 0.49",
      `Cost ${A}: at least $0.006000, 5 calls, unknown input + unknown output tokens`,
      `Cost ${B}: $0.002400, 2 calls, 2200 input + 360 output tokens`,
      `Cost ${C}: at least $0.000800, 2 calls, 2000 input + 80 output tokens`,
      ...flawLines,
      "Reused 4 saved answers.",
      "",
    ].join("\n"),
    stderr: "",
  });
  expect(await requests()).toBe(`${A} ${ALL}\n${C} encounters\n`);
});
