// test-tier: 0
// test-seconds: 10
// test-claim: The private-game engine only shrinks: a kind of act, a rule file or a stored field added
//   to it or its store is refused by file, as is a longer list, while fixes and deletions pass
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { gitEnvironment } from "../../packages/create-clockgrove/src/git.mjs";
import { checkPrivateGameEngine } from "../../scripts/check-private-game-engine.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const LIST = "scripts/private-game-engine.json";
const engine = (name) => `packages/simulator/src/${name}`;
const GAME = engine("private-game.ts");
const STORE = "apps/runtime/src/private-game-store.ts";

let directory;
let base;
const run = (command, args, env = {}) =>
  spawnSync(command, args, {
    cwd: directory,
    encoding: "utf8",
    env: { ...gitEnvironment(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", ...env },
  });
const git = (...args) => {
  const identity = ["-c", "user.name=Engine", "-c", "user.email=engine@example.invalid"];
  const result = run("git", [...identity, ...args]);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  return result.stdout.trim();
};
const commit = () => {
  git("add", "-A");
  git("commit", "-qm", "change");
  return git("rev-parse", "HEAD");
};
const script = path.join(root, "scripts/check-private-game-engine.mjs");
const against = (commit) => ({ CONTRACT_BASE_COMMIT: commit, NODE_NO_WARNINGS: "1" });
/** The problems `pnpm check` would refuse the checkout for, each without its advice. */
const check = async (commit = base) => {
  vi.stubEnv("CONTRACT_BASE_COMMIT", commit);
  const said = await checkPrivateGameEngine(directory).catch((error) => error.message);
  return said?.split("\n").map((line) => line.split(";")[0]) ?? [];
};
const write = (file, text) => writeFile(path.join(directory, file), text);
const edit = async (file, from, to) => {
  const text = await readFile(path.join(directory, file), "utf8");
  expect(text.split(from).length, `${file} holds ${from} once`).toBe(2);
  await write(
    file,
    text.replace(from, () => to),
  );
};
const list = async (change) => {
  const entries = JSON.parse(await readFile(path.join(directory, LIST), "utf8"));
  change(entries);
  await write(LIST, JSON.stringify(entries));
};
const reset = () => {
  git("reset", "-q", "--hard", base);
  git("clean", "-qfd");
};

beforeAll(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "clockgrove-private-game-engine-"));
  for (const name of ["packages/simulator/src", "apps/runtime/src", "apps/runtime/local", LIST])
    await cp(path.join(root, name), path.join(directory, name), { recursive: true });
  git("init", "-q", "-b", "main");
  base = commit();
});
afterAll(() => {
  vi.unstubAllEnvs();
  return rm(directory, { recursive: true, force: true });
});

const ACT = '  | { readonly kind: "wait" }\n';
const juggle = `${ACT}  | { readonly kind: "juggle" }\n`;

it("refuses each addition by its file", async () => {
  const additions = [
    // A kind of act, spelled out, through the engine's own type or taken from another package.
    [
      () => edit(GAME, ACT, juggle),
      `${GAME}: adds the act "juggle"`,
      `${GAME}: adds the stored field "PlainGameAction[juggle].kind"`,
    ],
    [
      () => edit(GAME, "PlainGameAction | SkillTry;", "PlainGameAction | SkillTry | KernelAct;"),
      `${GAME}: adds the act "KernelAct"`,
      `${GAME}: adds the stored field "GameAction & KernelAct"`,
    ],
    [
      () => edit(engine("expedition.ts"), '  | "refill"\n', '  | "refill"\n  | "dig"\n'),
      `${engine("expedition.ts")}: adds the act "dig"`,
    ],
    // A rule file: one the engine loads, one that loads the engine, and the store's.
    [
      async () => {
        await write(engine("barter.ts"), "export const fair = true;\n");
        await edit(GAME, "type SenseAction =", 'import "./barter.js";\ntype SenseAction =');
      },
      `${engine("barter.ts")}: is a new file of the engine`,
    ],
    [
      () => write(engine("tides.ts"), 'import type { GameEvent } from "./private-game.js";\n'),
      `${engine("tides.ts")}: is a new file of the engine`,
    ],
    [
      () => write("apps/runtime/src/debts.ts", 'import type { GameSql } from "./x.js";\n'),
      "apps/runtime/src/debts.ts: is a new file of the engine",
    ],
    [
      async () => {
        await write("apps/runtime/src/owed.ts", "export const owed = 1;\n");
        const media = "apps/runtime/src/private-game-media-store.ts";
        await edit(media, "type Row =", 'import "./owed.js";\ntype Row =');
      },
      "apps/runtime/src/owed.ts: is a new file of the engine",
    ],
    // A stored field: of the journal, of a game's position, of a saved game and of a table.
    [
      () => edit(GAME, 'kind: "start-over" };', 'kind: "start-over"; readonly why?: 1 };'),
      `${GAME}: adds the stored field "GameEvent[start-over].why"`,
    ],
    [
      () =>
        edit(engine("cave.ts"), "readonly phase: number;", "readonly phase: 1; readonly tide: 1;"),
      `${engine("cave.ts")}: adds the stored field "CaveState.tide"`,
    ],
    [
      () =>
        edit(
          STORE,
          "  journal: GameEvent[];\n  /**",
          "  journal: GameEvent[];\n  luck?: 1;\n  /**",
        ),
      `${STORE}: adds the stored field "StoredState.luck"`,
    ],
    [
      () => edit(STORE, "owner TEXT NOT NULL, state TEXT", "owner TEXT, luck INTEGER, state TEXT"),
      `${STORE}: adds the stored field "games.luck"`,
    ],
    // A root type renamed would leave the check nothing to read.
    [
      () => edit(engine("private-game-rounds.ts"), "interface RoundRecord {", "interface Round {"),
      `${engine("private-game-rounds.ts")}: RoundRecord is gone and Round is new`,
    ],
  ];
  for (const [add, ...problems] of additions) {
    await add();
    expect(await check()).toEqual(problems);
    reset();
  }
});

it("passes fixes, deletions and files outside the engine", async () => {
  await edit(GAME, "You are the only visitor here; the game stays yours.", "Only you are here.");
  await write(engine("weather-report.ts"), "export interface Report { readonly rain: number }\n");
  await write("apps/runtime/src/new-tool.ts", 'import "./private-games.js";\n');
  await edit(GAME, ACT, "");
  await edit(STORE, "status TEXT NOT NULL\n    ) STRICT;", "status TEXT\n    ) STRICT;");
  await rm(path.join(directory, engine("private-game-rounds.ts")));
  expect(await check()).toEqual([]);
  reset();
});

it("lets nothing deleted come back, and the list only get shorter", async () => {
  await edit(GAME, ACT, "");
  await rm(path.join(directory, engine("word.ts")));
  const deleted = commit();
  git("checkout", "-q", base, "--", GAME, engine("word.ts"));
  const back = [
    `${GAME}: adds the act "wait"`,
    `${GAME}: adds the stored field "PlainGameAction[wait].kind"`,
    `${engine("word.ts")}: is a new file of the engine`,
  ];
  expect(await check(deleted)).toEqual(back);
  git("reset", "-q", "--hard", deleted);
  // --shrink drops what is gone and nothing else.
  expect(run("node", [script, directory, "--shrink"], against(deleted)).status).toBe(0);
  const [before, after] = await Promise.all(
    [root, directory].map(async (at) => JSON.parse(await readFile(path.join(at, LIST), "utf8"))),
  );
  delete before[engine("word.ts")];
  const game = before[GAME];
  game.acts = game.acts.filter((name) => name !== "wait");
  game.fields = game.fields.filter((name) => name !== "PlainGameAction[wait].kind");
  expect(after).toEqual(before);
  const shrunk = commit();
  expect(await check(shrunk)).toEqual([]);
  // Listing an addition does not admit it.
  await edit(GAME, '  | { readonly kind: "rest" }\n', '  | { readonly kind: "rest" | "juggle" }\n');
  await list((entries) => {
    entries[GAME].acts.push("juggle");
    entries[GAME].fields.push("PlainGameAction[juggle].kind");
    entries[engine("tides.ts")] = {};
  });
  expect(await check(shrunk)).toEqual([
    `${GAME}: adds the act "juggle"`,
    `${GAME}: adds the stored field "PlainGameAction[juggle].kind"`,
    `${LIST}: adds the act "juggle" of ${GAME}`,
    `${LIST}: adds the stored field "PlainGameAction[juggle].kind" of ${GAME}`,
    `${LIST}: adds ${engine("tides.ts")}`,
  ]);
  const { status, stderr } = run("node", [script, directory], against(shrunk));
  expect([status, stderr.split("\n")[0].split(";")[0]]).toEqual([
    1,
    `${GAME}: adds the act "juggle"`,
  ]);
  reset();
});
