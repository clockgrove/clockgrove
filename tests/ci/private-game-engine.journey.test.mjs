// test-tier: 0
// test-seconds: 10
// test-claim: The private-game engine only shrinks: a kind of act, a rule file or a stored field added
//   to it or its store is refused by file, as is a longer list, while fixes and deletions pass
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
const CAVE = engine("cave.ts");
const WORD = engine("word.ts");
const INDEX = engine("index.ts");
const runtime = (name) => `apps/runtime/src/${name}`;
const STORE = runtime("private-game-store.ts");
const MEDIA = runtime("private-game-media-store.ts");
const NEWS = runtime("private-game-news.ts");

// A small engine and store of the test's own, each declaration where the check looks for the real
// one, so the real engine can lose any file or line without a change here.
const SOURCES = {
  [GAME]: `import type { Belief } from "./word.js";
export type GameAction =
  | { readonly kind: "wait" }
  | { readonly kind: "move"; readonly exit: string };
export type Refusal = { readonly code: string; readonly reason: string };
export interface GameAnswer { readonly turn: number; readonly refusal?: Refusal }
export type GameEvent =
  | { readonly kind: "action"; readonly action: GameAction }
  | { readonly kind: "start-over" };
interface Turn { readonly belief: Belief }
export const waited = "You wait.";
`,
  [WORD]: `export type WordAct = "forgive" | "refuse";
export interface Belief { readonly sure: number }
`,
  [CAVE]: `export interface CaveState { readonly phase: number }
type Move = { action: string; key: string; message: string };
export function menu(exits: readonly string[]) {
  const moves: Move[] = [];
  moves.push({ action: "wait", key: "wait", message: "You wait." });
  for (const exit of exits) moves.push({ action: \`go \${exit}\`, key: \`go:\${exit}\`, message: "" });
  return moves;
}
`,
  [engine("private-game-rounds.ts")]: "export interface RoundRecord { readonly round: number }\n",
  [INDEX]: `export type { GameAnswer, GameEvent } from "./private-game.js";
export type { WordAct } from "./word.js";
`,
  [STORE]: `import type { GameAnswer, GameEvent } from "@clockgrove/simulator";
import { changedNews } from "./private-game-news.js";
export interface GameSql { exec(sql: string): void; query(sql: string, ...values: string[]): void }
interface StoredState {
  journal: GameEvent[];
  refusal: NonNullable<GameAnswer["refusal"]> | null;
}
function stored(state: StoredState) {
  const journal = state.journal.map((entry) => entry);
  return JSON.stringify({ ...state, journal });
}
export function openGameStore(db: GameSql) {
  db.exec("CREATE TABLE games (id TEXT NOT NULL, state TEXT NOT NULL) STRICT;");
  return {
    save(id: string, journal: GameEvent[], answer: GameAnswer) {
      const kept = { journal, refusal: answer.refusal ?? null };
      db.query("UPDATE games SET state = ? WHERE id = ?", stored(kept), id);
    },
    news: () => db.query("UPDATE games SET state = ?", JSON.stringify(changedNews(3))),
  };
}
`,
  [MEDIA]: `import type { GameSql } from "./private-game-store.js";
export const media = (db: GameSql) => db.exec("CREATE TABLE game_media (item TEXT) STRICT;");
`,
  [NEWS]: `export interface NewsAgreement { readonly limit: number }
export const changedNews = (limit: number): NewsAgreement => ({ limit });
`,
};
const RECORDED = {
  [NEWS]: { fields: ["NewsAgreement.limit", "changedNews.limit"] },
  [MEDIA]: { fields: ["game_media.item"] },
  [STORE]: {
    fields: [
      ...["StoredState.journal", "StoredState.refusal", "games.id", "games.state"],
      ...["stored & ...StoredState", "stored.journal", "stored.refusal"],
    ],
  },
  [CAVE]: {
    acts: [`\`go \${string}\``, `\`go:\${string}\``, "wait"],
    fields: ["CaveState.phase"],
  },
  [engine("private-game-rounds.ts")]: { fields: ["RoundRecord.round"] },
  [GAME]: {
    acts: ["move", "wait"],
    fields: [
      ...["GameAction[move].exit", "GameAction[move].kind", "GameAction[wait].kind"],
      ...["GameEvent[action].action", "GameEvent[action].kind", "GameEvent[start-over].kind"],
      ...["Refusal.code", "Refusal.reason", "Turn.belief"],
    ],
  },
  [WORD]: { acts: ["forgive", "refuse"], fields: ["Belief.sure"] },
};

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
  for (const [file, text] of Object.entries({ ...SOURCES, [LIST]: JSON.stringify(RECORDED) })) {
    await mkdir(path.dirname(path.join(directory, file)), { recursive: true });
    await write(file, text);
  }
  git("init", "-q", "-b", "main");
  base = commit();
});
afterAll(() => {
  vi.unstubAllEnvs();
  return rm(directory, { recursive: true, force: true });
});

const ACT = '  | { readonly kind: "wait" }\n';
const juggle = `${ACT}  | { readonly kind: "juggle" }\n`;
const loads = (file, from) => edit(file, SOURCES[file], `import "${from}";\n${SOURCES[file]}`);

it("refuses each addition by its file", async () => {
  expect(await check()).toEqual([]);
  const additions = [
    // A kind of act: the engine's own, another package's, a character's and a cave's command.
    [
      () => edit(GAME, ACT, juggle),
      `${GAME}: adds the act "juggle"`,
      `${GAME}: adds the stored field "GameAction[juggle].kind"`,
    ],
    [
      () => edit(GAME, ACT, `${ACT}  | KernelAct\n`),
      `${GAME}: adds the act "KernelAct"`,
      `${GAME}: adds the stored field "GameAction & KernelAct"`,
    ],
    [() => edit(WORD, '| "refuse"', '| "refuse" | "bribe"'), `${WORD}: adds the act "bribe"`],
    [
      () =>
        edit(CAVE, "  for (const", '  moves.push({ action: "sing", key: "sing" });\n  for (const'),
      `${CAVE}: adds the act "sing"`,
    ],
    // A rule file: one the engine loads, one that loads the engine, and the runtime's, whichever of
    // its files loads it, by path or through the simulator's index.
    [
      async () => {
        await write(engine("barter.ts"), "export const fair = true;\n");
        await loads(GAME, "./barter.js");
      },
      `${engine("barter.ts")}: is a new file of the engine`,
    ],
    [
      () => write(engine("tides.ts"), 'import type { GameEvent } from "./private-game.js";\n'),
      `${engine("tides.ts")}: is a new file of the engine`,
    ],
    [
      () => write(runtime("debts.ts"), 'import type { GameSql } from "./x.js";\n'),
      `${runtime("debts.ts")}: is a new file of the engine`,
    ],
    [
      async () => {
        await write(runtime("signal-limits.ts"), "export const most = 1;\n");
        await loads(NEWS, "./signal-limits.js");
      },
      `${runtime("signal-limits.ts")}: is a new file of the engine`,
    ],
    [
      async () => {
        await write(engine("barter.ts"), "export const fair = true;\n");
        await write(INDEX, `${SOURCES[INDEX]}export { fair } from "./barter.js";\n`);
        await write(NEWS, `import { fair } from "@clockgrove/simulator";\n${SOURCES[NEWS]}`);
      },
      `${engine("barter.ts")}: is a new file of the engine`,
    ],
    // A stored field: of the journal, of a position, of a saved game, of a type of the simulator's
    // that the store saves, and of a table.
    [
      () => edit(GAME, 'kind: "start-over" }', 'kind: "start-over"; readonly why?: 1 }'),
      `${GAME}: adds the stored field "GameEvent[start-over].why"`,
    ],
    [
      () => edit(CAVE, "readonly phase: number", "readonly phase: 1; readonly tide: 1"),
      `${CAVE}: adds the stored field "CaveState.tide"`,
    ],
    [
      () => edit(STORE, "  journal: GameEvent[];\n", "  journal: GameEvent[];\n  luck?: 1;\n"),
      `${STORE}: adds the stored field "StoredState.luck"`,
    ],
    [
      () => edit(GAME, "readonly reason: string }", "readonly reason: string; retryable?: true }"),
      `${GAME}: adds the stored field "Refusal.retryable"`,
    ],
    [
      () => edit(STORE, "(id TEXT NOT NULL,", "(id TEXT, luck INTEGER,"),
      `${STORE}: adds the stored field "games.luck"`,
    ],
    // A field no type declares: where the JSON is written, in what goes into it, or put in later.
    [
      () => edit(STORE, "...state, journal }", "...state, journal, count: journal.length }"),
      `${STORE}: adds the stored field "stored.count"`,
    ],
    [
      () => edit(STORE, "(entry) => entry", "(entry) => ({ ...entry, luck: 1 })"),
      `${STORE}: adds the stored field "stored.journal & ...entry"`,
      `${STORE}: adds the stored field "stored.journal.luck"`,
    ],
    [
      () => edit(STORE, "?? null };", "?? null, luck: 1 };"),
      `${STORE}: adds the stored field "stored.luck"`,
    ],
    [
      () =>
        edit(
          STORE,
          "return JSON.stringify({ ...state, journal });",
          "const all: any = { ...state, journal };\n  all.luck = 1;\n  return JSON.stringify(all);",
        ),
      `${STORE}: adds the stored field "stored.luck"`,
    ],
    [
      () => edit(NEWS, "({ limit })", "({ limit, luck: 1 })"),
      `${NEWS}: adds the stored field "changedNews.luck"`,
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
  await edit(GAME, "You wait.", "Time passes.");
  await edit(CAVE, "You wait.", "Time passes.");
  await edit(STORE, "(state: StoredState) {", "(given: StoredState) {\n  const state = given;");
  await edit(STORE, "id TEXT NOT NULL", "id TEXT");
  await write(engine("weather-report.ts"), "export interface Report { readonly rain: number }\n");
  await write(runtime("new-tool.ts"), 'import "./private-game-news.js";\n');
  await edit(GAME, ACT, "");
  await rm(path.join(directory, engine("private-game-rounds.ts")));
  expect(await check()).toEqual([]);
  reset();
});

it("lets nothing deleted come back, and the list only get shorter", async () => {
  await edit(GAME, ACT, "");
  await rm(path.join(directory, WORD));
  const deleted = commit();
  git("checkout", "-q", base, "--", GAME, WORD);
  expect(await check(deleted)).toEqual([
    `${GAME}: adds the act "wait"`,
    `${GAME}: adds the stored field "GameAction[wait].kind"`,
    `${WORD}: is a new file of the engine`,
  ]);
  git("reset", "-q", "--hard", deleted);
  // --shrink drops what is gone and nothing else.
  expect(run("node", [script, directory, "--shrink"], against(deleted)).status).toBe(0);
  const { [WORD]: _, ...left } = RECORDED;
  const without = (names, gone) => names.filter((name) => name !== gone);
  const { acts, fields } = left[GAME];
  expect(JSON.parse(await readFile(path.join(directory, LIST), "utf8"))).toEqual({
    ...left,
    [GAME]: { acts: without(acts, "wait"), fields: without(fields, "GameAction[wait].kind") },
  });
  const shrunk = commit();
  expect(await check(shrunk)).toEqual([]);
  // Listing an addition does not admit it, and neither is a name listed twice.
  await edit(GAME, 'kind: "start-over" }', 'kind: "start-over" | "juggled" }');
  await list((entries) => {
    entries[GAME].acts.push("move");
    entries[GAME].fields.push("GameEvent[juggled].kind");
    entries[engine("tides.ts")] = {};
  });
  expect(await check(shrunk)).toEqual([
    `${GAME}: adds the stored field "GameEvent[juggled].kind"`,
    `${LIST}: adds the act "move" of ${GAME}`,
    `${LIST}: adds the stored field "GameEvent[juggled].kind" of ${GAME}`,
    `${LIST}: adds ${engine("tides.ts")}`,
  ]);
  const { status, stderr } = run("node", [script, directory], against(shrunk));
  expect([status, stderr.split("\n")[0].split(";")[0]]).toEqual([
    1,
    `${GAME}: adds the stored field "GameEvent[juggled].kind"`,
  ]);
  git("checkout", "-q", shrunk, "--", GAME, LIST);
  const text = await readFile(path.join(directory, LIST), "utf8");
  await write(LIST, `{${JSON.stringify(GAME)}: {},${text.slice(1)}`);
  expect(await check(shrunk)).toEqual([`${LIST}: names a file or a kind twice`]);
  reset();
});

it("names each author tool and its path to the engine through helpers and mixed exports", async () => {
  reset();
  const cli = "packages/simulator/cli/check.ts";
  const media = "packages/world-toolchain/src/media.mjs";
  const helper = "packages/world-toolchain/src/view.mjs";
  const others = ["packages/create-clockgrove/", "scripts/browser-host/", "templates/game-target/"];
  const pages = others.map((folder) => folder + "src/load.ts");
  for (const file of [cli, media, ...pages])
    await mkdir(path.dirname(path.join(directory, file)), { recursive: true });
  await write(cli, 'import "../src/cave.js";');
  await write(media, 'await import("./view.mjs");');
  await write(helper, 'import { seedGenesis } from "@clockgrove/simulator";');
  for (const page of pages) await write(page, 'import "@clockgrove/simulator";');
  expect(await check()).toEqual(
    expect.arrayContaining([
      ...pages.map((page) => page + " -> " + INDEX + " -> " + GAME),
      cli + " -> " + CAVE,
      media + " -> " + helper + " -> " + INDEX + " -> " + GAME,
    ]),
  );
  reset();
});
