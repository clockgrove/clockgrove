// test-tier: 1 (30s)
// test-reason: Starts an installed package
// test-seconds: 26
// test-claim: The installed text guide builds, wins, replays and stages games privately, including the assistant's five task answers.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { parse } from "yaml";

const move = (exit: string) => ({ player: 1, kind: "move", exit });
const pickup = (objectId: string) => ({ player: 1, kind: "pickup", objectId });
const offer = (act: object) => ({ player: 1, kind: "offer", act });
const rescue = [move("board"), pickup("play.log"), move("leave")];
const routes = [
  [move("east")],
  [offer({ kind: "touch" }), pickup("visitor-object-0")],
  [
    pickup("play.crank"),
    offer({ kind: "use", use: "open", toolId: "play.crank", targetId: "play.sluice" }),
    { player: 1, kind: "drop", objectId: "play.crank" },
  ],
  [pickup("play.lamp"), move("inside"), offer({ kind: "light", target: "play.lamp" }), move("up")],
  [pickup("play.wire"), offer({ kind: "give", objectId: "play.wire", to: "play.reed" })],
  rescue,
];

it("builds every installed living declaration, wins each puzzle and checks the assistant's task responses", async () => {
  const cwd = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "living-games-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const { commands } = JSON.parse(
    execFileSync(
      "npm",
      [
        "exec",
        "--offline",
        "--yes",
        "--package",
        process.env.SCAFFOLD_TEST_TARBALL!,
        "--",
        "make-a-world-install",
        "--harness",
        "codex",
      ],
      {
        cwd,
        encoding: "utf8",
        env: { ...process.env, npm_config_cache: process.env.SCAFFOLD_TEST_NPM_CACHE! },
      },
    ),
  );
  function run(...args: string[]) {
    const result = spawnSync(commands.clockgrove[0], ["pack", ...args], { cwd, encoding: "utf8" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return result.stdout;
  }
  async function build(name: string, draft: string) {
    await writeFile(join(cwd, name + ".json"), draft);
    return run("from-text", "--brief", name + ".json", "--out", name, "--search", "win");
  }
  const guide = await readFile(join(cwd, ".agents/skills/make-a-world/references/text.md"), "utf8");
  const examples = [...guide.matchAll(/```json\n([\s\S]*?)\n```/gu)];
  expect(examples).toHaveLength(routes.length);
  for (const [i, example] of examples.entries()) {
    const { result } = JSON.parse(await build("guide-" + i, example[1]!));
    expect(result).toMatchObject({ search: "win", ending: i === 0 ? "landed" : "done" });
    expect(result.walkthrough).toEqual(routes[i]);
  }
  // Keep inline declaration names grounded in the checked policies, including compiler defaults.
  const vocabulary = new Set<string>();
  for (const i of routes.keys()) {
    JSON.parse(
      await readFile(join(cwd, `guide-${i}/resources/policies/visitors.json`), "utf8"),
      (key, value: unknown) => {
        vocabulary.add(key);
        if (typeof value === "string") vocabulary.add(value);
        return value;
      },
    );
  }
  const teaching = guide.split("## Check each revision")[0]!.replace(/```[\s\S]*?```/gu, "");
  for (const [, term] of teaching.matchAll(/`([a-zA-Z][\w.-]*)`/gu)) {
    if (
      [
        "draft.json",
        "presentation.json",
        "image",
        "audio",
        "result.walkthrough",
        "result.ending",
      ].includes(term!)
    )
      continue;
    expect(vocabulary.has(term!), term).toBe(true);
  }
  await buildCraft(cwd, build, run);
  // Linger long enough for the fatal question, confirm, then try again from the dock.
  const retry = [
    move("board"),
    offer({ kind: "wait", minutes: 1 }),
    { player: 1, kind: "fatal" },
    ...rescue,
  ];
  expect(
    JSON.parse(
      run(
        "walkthrough",
        "--pack",
        "guide-5",
        "--game",
        "play.rescue",
        "--steps",
        JSON.stringify(retry),
      ),
    ).result,
  ).toMatchObject({ ending: "done", steps: 6 });

  // Replay the assistant's actual drafts and grade fresh CLI output, never a saved success log.
  const answers = JSON.parse(
    await readFile(join(import.meta.dirname, "fixtures/living-games.json"), "utf8"),
  );
  const task = parse(
    await readFile(join(import.meta.dirname, "../plugin/evals/living/case.yaml"), "utf8"),
  );
  const names = ["fossils", "bells", "ice", "bakery", "reef"];
  expect(Object.keys(answers).sort()).toEqual([...names].sort());
  for (const [index, name] of names.entries()) {
    const grader = task.graders[index + 1];
    expect(grader.target.path).toBe(name + ".log");
    expect(task.execution.prompt).toContain(name + ".json");
    const stdout = await build(name, JSON.stringify(answers[name]));
    const win = new RegExp(grader.pattern);
    expect(stdout).toMatch(win);
    expect(stdout.replace('"status":"ok"', '"status":"failed"')).not.toMatch(win);
  }
  await prepareRelease(cwd, commands.clockgrove[0]);
});

/** Every draft of the craft guide wins as taught, and its kept win replays by name. */
async function buildCraft(
  cwd: string,
  build: (name: string, draft: string) => Promise<string>,
  run: (...args: string[]) => string,
) {
  const guide = await readFile(
    join(cwd, ".agents/skills/make-a-world/references/craft.md"),
    "utf8",
  );
  const drafts = [...guide.matchAll(/```json\n([\s\S]*?)\n```/gu)].map((match) => match[1]!);
  const taught = [
    ["pickup", "pickup", "pickup", "shop-work", "shop-buy"],
    ["trade-offer", "trade-accept"],
    ["pickup", "read", "use"],
    ["setup", "move"],
    ["pickup"],
  ];
  expect(drafts).toHaveLength(taught.length);
  for (const [index, draft] of drafts.entries()) {
    const { result } = JSON.parse(await build("craft-" + index, draft));
    const steps: { kind: string; act?: { kind: string } }[] = result.walkthrough;
    expect(steps.map(({ kind, act }) => act?.kind ?? kind)).toEqual(taught[index]);
    const pack = ["--pack", "craft-" + index];
    const [game] = JSON.parse(draft).policy.games;
    const acts = JSON.stringify(steps);
    run("walkthrough", ...pack, "--game", game.id, "--steps", acts, "--save", "first");
    const { result: replay } = JSON.parse(run("walkthrough", ...pack, "--win", "first"));
    expect(replay).toMatchObject({ ending: "done", steps: steps.length });
  }
}

async function prepareRelease(cwd: string, cli: string) {
  const guide = await readFile(
    join(cwd, ".agents/skills/make-a-world/references/curtain.md"),
    "utf8",
  );
  const draft = JSON.parse(guide.match(/```json\n([\s\S]*?)\n```/u)![1]!);
  const [game] = draft.policy.games;
  expect(game.hints).toMatchObject([{ point: "bow" }]);
  expect(game.turns.phases).toMatchObject([{ rule: "together", waitFor: "everyone" }]);
  expect(game.players.roles).toEqual(["world-guest"]);
  await writeFile(join(cwd, "curtain.json"), JSON.stringify(draft));
  await symlink(cli, join(cwd, "clockgrove"));
  const checkout = join(import.meta.dirname, "../../..");
  await symlink(join(checkout, "node_modules/wrangler"), join(cwd, "wrangler"), "dir");
  const options = {
    cwd,
    encoding: "utf8",
    env: {
      PATH: cwd + ":" + process.env.PATH,
      checkout,
      HOME: cwd,
      NODE_PATH: cwd,
      NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE,
      TMPDIR: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Author",
      GIT_AUTHOR_EMAIL: "author@example.invalid",
      GIT_COMMITTER_NAME: "Author",
      GIT_COMMITTER_EMAIL: "author@example.invalid",
    },
  } as const;
  execFileSync("git", ["init", "-q", "-b", "main", "world"], options);
  const [solo, duet, stage, prepare] = [...guide.matchAll(/```sh\n([\s\S]*?)\n```/gu)].map(
    (m) => m[1]!,
  );
  function play(script: string) {
    const result = spawnSync("sh", ["-ec", script], options);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return result.stdout;
  }
  expect(JSON.parse(play(solo!)).result).toMatchObject({
    ending: "encore",
    steps: 3,
    guests: true,
  });
  expect(JSON.parse(await readFile(join(cwd, "win.json"), "utf8"))).toEqual([
    move("left"),
    offer({ kind: "say", text: "Gossamer" }),
    move("onstage"),
  ]);
  expect(JSON.parse(play(duet!).trim().split("\n").at(-1)!)).toMatchObject({
    status: "ok",
    result: { ending: "home", steps: 27 },
  });
  play(stage!);
  play(prepare!);
  expect(play("git -C world status --porcelain; git -C world remote")).toBe("");
  expect(play("git -C world ls-files")).toContain("curtain/win.json");
  expect(await readdir(join(cwd, "invitation"))).toEqual(["README.txt"]);
  expect(await readFile(join(cwd, "invitation/README.txt"), "utf8")).toBe(
    "The last cue — Can you raise the curtain before your entrance?\n",
  );
  expect(
    JSON.parse(
      play(
        'cd world/curtain && clockgrove pack walkthrough --pack curtain-pack --game cue --steps "$(cat win.json)"',
      ),
    ).result.ending,
  ).toBe("encore");
}
