import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";
import { writePrivateLighthouse } from "../../simulator/test/fixtures/private-lighthouse.js";
import { installRuntime } from "./installed-runtime.js";

// The author's wording for the ruled attempt; the agent's own words are never saved.
const text = "Pry at the desk drawer with the hammer claw, scratching the wood.";
const agentText = "I'll jam the claw under the drawer lip and lever it, as my notes say.";
const pair = { toolId: "beacon.hammer", targetId: "beacon.desk" };
// The living referee chooses both operands from the player's words.
const mark = { kind: "mark", grade: 1, ...pair };

it("skips an AI-ruled golden unless live and counts the scripted repeats that match", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "playtest-live-golden-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const options = await installRuntime(cwd);
  await writePrivateLighthouse(join(cwd, "lighthouse"), "gallery");
  const { id, version } = JSON.parse(await readFile(join(cwd, "lighthouse/manifest.json"), "utf8"));
  const state = { look: { name: "Lighthouse hall" }, inventory: [], score: 0 };
  const things = [
    { id: pair.toolId, name: "Hammer" },
    { id: pair.targetId, name: "Desk" },
  ];
  await writeFile(
    join(cwd, "record.json"),
    JSON.stringify({
      won: true,
      pack: { id, version },
      calls: [
        {
          name: "start_game",
          answer: { gameId: "g", answer: { outcome: "playing", look: { things } } },
        },
        {
          name: "act",
          input: { gameId: "g", token: "t", action: { kind: "attempt", text: agentText, ...pair } },
          answer: { outcome: "playing", ruling: { changed: true, mark: 1 }, ...state },
        },
        // The last played answer sets the record's result, as the recorder reads it.
        {
          name: "look",
          input: { gameId: "g", token: "t" },
          answer: { outcome: "won", ...state },
        },
      ],
    }),
  );
  const postgres = execFileSync("pg_config", ["--bindir"], options).trim();
  const clockgrove = (...args: string[]) =>
    promisify(execFile)(
      process.execPath,
      ["node_modules/.bin/clockgrove", "world", "playtest", ...args],
      {
        ...options,
        env: {
          ...options.env,
          PATH: `${postgres}:${process.env.PATH}`,
          XDG_STATE_HOME: cwd,
          VERCEL_AI_GATEWAY_API_KEY: "",
        },
      },
    );
  const save = ["save", "--pack", "lighthouse", "--record", "record.json", "--name", "mark"];
  await expect(clockgrove(...save)).rejects.toMatchObject({
    code: 1,
    stderr: "Step 1 was ruled by the referee; give its wording with --wording STEP=TEXT.\n",
  });
  expect((await clockgrove(...save, "--wording", `1=${text}`)).stdout).toBe(
    "Saved lighthouse/playtest-goldens/mark.json\n",
  );
  const saved = await readFile(join(cwd, "lighthouse/playtest-goldens/mark.json"), "utf8");
  expect(saved).not.toContain("my notes");
  const golden = JSON.parse(saved);
  expect(golden.steps).toEqual([
    {
      action: { kind: "attempt", text, toolId: { name: "Hammer" }, targetId: { name: "Desk" } },
      outcome: "playing",
      ruled: true,
      state: { place: "Lighthouse hall", carried: [], score: 0 },
    },
  ]);
  expect(await clockgrove("replay", "--pack", "lighthouse")).toMatchObject({
    stdout: "Skipped live golden mark (replay with --live --repeats N)\n",
  });

  const rulings = join(cwd, "rulings.json");
  const live = [
    "replay",
    "--pack",
    "lighthouse",
    "--live",
    "--repeats",
    "3",
    "--referee-script",
    rulings,
  ];
  await writeFile(
    rulings,
    JSON.stringify({ [text]: [mark, mark, { refused: "referee-unavailable" }] }),
  );
  await expect(clockgrove(...live)).rejects.toMatchObject({
    code: 1,
    stdout:
      "mark: failed, 2 of 3 repeats matched\n  step 1 (attempt): 2 of 3 matched\n  repeat 3 failed at step 1 (attempt): outcome expected playing, got referee-unavailable\n",
  });
  await writeFile(rulings, JSON.stringify({ [text]: [mark, mark, mark] }));
  expect((await clockgrove(...live)).stdout).toBe(
    "mark: passed, 3 of 3 repeats matched\n  step 1 (attempt): 3 of 3 matched\n",
  );
});
