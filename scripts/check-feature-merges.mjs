#!/usr/bin/env node
// Two features that each add a section of world state and a game option and pack declaration merge with no
// conflict, and the merged tree is a world with both (packages/domain/docs/sections.md). This makes
// two branches from one commit of a scratch clone, with this checkout's sources in it. Each adds
// one feature, whose names are neighbours in the alphabet, so that any list they shared would
// conflict. Git merges them with no merge driver, as GitHub's merge queue does.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";

const run = promisify(execFile);
const packages = ["contracts", "domain", "kernel", "world-pack-sdk"];
const sources = [
  ...packages.map((name) => `packages/${name}`),
  ".gitignore",
  "tsconfig.base.json",
  "scripts/feature-lists.mjs",
  "scripts/source-lists.mjs",
];
const [FIRST, SECOND] = ["tallies", "tallyho"];

/** The files of one feature: all that it adds. */
const feature = (id) => ({
  [`packages/domain/docs/game-${id}.md`]: `# ${id}\n\nPlayers can record the declared count once.\n`,
  [`packages/domain/src/game-options/${id}.ts`]: `// game-order: after lifecycle
import { z } from "zod";
import { type GameOption, person, personOf } from "../game-option.js";

declare module "../games.js" {
  interface GameDeclaration { readonly ${id}?: number }
  interface OpenGame { readonly ${id}?: number }
  interface GameOptionFacts { ${id}: { readonly action:"game-${id}"; readonly count:number } }
}
declare module "../game-option.js" {
  interface GameOptionActs { ${id}: { readonly kind:"game-${id}"; readonly gameId:string } }
}

export const option: GameOption = {
  keys:["${id}"],
  reader:()=>({raw,at,whole})=>raw.${id} === undefined ? {} : { ${id}:whole(raw.${id},at+".${id}",1) },
  open:{${id}:z.number().int().positive().optional()},
  acts:[{
    kind:"game-${id}", fields:["gameId"],
    decide(game,open,member) {
      if(!game.${id} || open.${id}) return {ok:false,code:"no-${id}",reason:"No count available."};
      return {ok:true,fact:{action:"game-${id}",...personOf(member),gameId:open.gameId,count:game.${id}}};
    }
  }],
  facts:[{
    schema:z.strictObject({action:z.literal("game-${id}"),...person,count:z.number().int().positive()}),
    apply({fact,changed}) {
      if(fact.action!=="game-${id}") throw new Error("wrong action");
      return changed({${id}:fact.count});
    }
  }]
};
`,
  [`packages/domain/src/sections/${id}.ts`]: `import { DomainValidationError } from "../actor-process.js";
import { declare } from "../events/declaration.js";
import type { SectionReducer, WorldSection } from "../section.js";

declare module "../section.js" {
  interface WorldSections {
    ${id}: {
      state: "${id}";
      events: Readonly<{ type: "${id}.counted"; payload: Readonly<{ count: number }> }>;
      command: "${id}";
    };
  }
}
declare module "../world.js" {
  interface WorldState {
    readonly ${id}?: number;
  }
}

const reduce: SectionReducer<"${id}"> = (_state, event, advanced) => ({
  ...advanced,
  ${id}: (advanced.${id} ?? 0) + event.payload.count,
});

export const ${id}Section: WorldSection<"${id}"> = {
  id: "${id}",
  state: {
    ${id}: {
      check({ ${id} }) {
        if (!Number.isSafeInteger(${id}))
          throw new DomainValidationError("state.${id}", "expected a count");
      },
    },
  },
  events: { "${id}.counted": declare(1, null, null, null) },
  reduce,
};
`,
  [`packages/world-pack-sdk/src/declarations/${id}.ts`]: `import type { VisitorDeclaration } from "../declaration.js";
import { nonNegativeInteger } from "../validation/shape.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    ${id}: { policy: "${id}" };
  }
}
declare module "../visitor-policy.js" {
  interface VisitorPolicy {
    readonly ${id}?: number;
  }
}

export const ${id}Declaration: VisitorDeclaration<"${id}"> = {
  id: "${id}",
  policy: { ${id}: { read: (value, at) => nonNegativeInteger(value, at, "INVALID_POLICY") } },
};
`,
  [`packages/kernel/src/visitor/declarations/${id}.ts`]: `declare module "../map.js" {
  interface VisitorMap {
    readonly ${id}?: number;
  }
}

export type {};
`,
});

/** Reads both features' fields as a command and an act do, which compiles only with both in. */
const typed = `import type { CommandWorld } from "@clockgrove/domain";
import type { VisitorMap } from "./visitor/map.js";

export const counted = (world: CommandWorld, map: VisitorMap): (number | undefined)[] => [
  world.${FIRST},
  world.${SECOND},
  map.${FIRST},
  map.${SECOND},
];
`;

/** What the merged world does with both, by its public functions. */
const probe = `import { readFileSync } from "node:fs";
import * as domain from "@clockgrove/domain";
import { decideGame } from "./src/visitor/families/games.js";
import { parseVisitorPolicy } from "@clockgrove/world-pack-sdk";
const refusal = (call) => {
  try {
    call();
  } catch (error) {
    return error.path + " | " + error.message;
  }
};
const [sample, policy] = process.argv.slice(2).map((file) => JSON.parse(readFileSync(file, "utf8")));
const { initialState } = domain.decodeWorldScenario(sample, "a".repeat(64));
const event = (type, count) => ({
  schemaVersion: 1,
  type,
  payload: { count },
  tenantId: initialState.tenantId,
  worldId: initialState.worldId,
  timelineId: initialState.timelineId,
  partitionId: initialState.partitionId,
  simulationTime: initialState.simulationTime,
  attribution: {
    effectiveActorId: "resident",
    causalRootActionId: "action",
    authorityDecisionId: "decision",
  },
  policyVersions: {},
});
const world = domain.createWorldState({ ...initialState, ${FIRST}: 1, ${SECOND}: 2 });
const after = [event("${FIRST}.counted", 10), event("${SECOND}.counted", 20)].reduce(
  domain.reduceWorldEvent,
  world,
);
const read = parseVisitorPolicy({ ...policy, ${FIRST}: 3, ${SECOND}: 4, games:[{
  id:"count",name:"Count",about:"Count once.",players:{min:1,max:1},start:{on:"players"},
  endings:[{id:"done",name:"Done",how:"Wait",says:"Done",when:{is:"elapsed",ms:1},result:"win"}],
  ${FIRST}:5,${SECOND}:6
}] });
const who = {principalId:"p",worldMembershipId:"m",personaId:"a",roles:[],visitors:[]};
let games;
function play(action) {
  const decision = decideGame(read.games,games,who,action);
  if (!decision.ok) return decision.code;
  games = domain.applyGameFact(games,domain.gameFactOf(decision.fact),0n);
  domain.validateGamesState(games);
  return decision.fact.action;
}
play({kind:"game-start",game:"count"});
const acts = ["game-${FIRST}","game-${SECOND}"].flatMap(kind=>{
  const action={kind,gameId:games.open[0].gameId};
  return [domain.gameActFields[kind],play(action),play(action)];
});
const saved = games.open[0];
console.log(
  JSON.stringify({
    acts,
    saved:[saved.${FIRST},saved.${SECOND}],
    state: [after.${FIRST}, after.${SECOND}],
    policy: [read.${FIRST}, read.${SECOND}],
    refused: [
      refusal(() => domain.createWorldState({ ...world, ${FIRST}: "x" })),
      refusal(() => domain.reduceWorldEvent(world, event("${SECOND}.counted", 0.5))),
      refusal(() => parseVisitorPolicy({ ...policy, ${SECOND}: -1 })),
      refusal(() => parseVisitorPolicy({ ...policy, tallyhos: 1 })),
    ],
  }),
);
`;

/** Edits that leave a part of a feature out, each with what the compiler must name. */
const leftOut = [
  ["noreducer", "domain/src/sections", "  reduce,\n", "", "'reduce'"],
  ["nostate", "domain/src/sections", 'state: "nostate";', "", '"nostate"'],
  [
    "noexport",
    "domain/src/sections",
    "export const noexportSection",
    "const other",
    "noexportSection",
  ],
  ["nofield", "world-pack-sdk/src/declarations", 'policy: "nofield"', "", '"nofield"'],
  ["noreader", "world-pack-sdk/src/declarations", / {2}policy: .*\n/u, "", "'policy'"],
];

export async function checkFeatureMerges(root) {
  const scratch = await mkdtemp(path.join(tmpdir(), "feature-merges-"));
  const clone = path.join(scratch, "clone");
  // A hook that calls this names its own repository in the environment.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );
  const git = async (cwd, ...args) =>
    (
      await run(
        "git",
        [
          ...[
            "user.name=Check",
            "user.email=check@example.org",
            "core.hooksPath=/dev/null",
          ].flatMap((setting) => ["-c", setting]),
          ...args,
        ],
        { cwd, env: { ...env, GIT_LFS_SKIP_SMUDGE: "1" }, maxBuffer: 64 * 1024 * 1024 },
      )
    ).stdout;
  const write = async (files) => {
    for (const [file, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(clone, file)), { recursive: true });
      await writeFile(path.join(clone, file), text);
    }
  };
  const project = path.join(clone, "merged.json");
  const compile = () => {
    return run(path.join(root, "node_modules/.bin/tsc"), ["--project", project], {
      cwd: clone,
      maxBuffer: 64 * 1024 * 1024,
    }).then(
      () => "",
      (error) => error.stdout || error.message,
    );
  };
  try {
    await git(root, "clone", "--quiet", "--shared", "--no-checkout", root, clone);
    await git(clone, "read-tree", "HEAD");
    const listed = await git(
      root,
      ...["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", ...sources],
    );
    await Promise.all(
      [...new Set(listed.split("\0"))].filter(Boolean).map(async (file) => {
        await mkdir(path.dirname(path.join(clone, file)), { recursive: true });
        // A file deleted but not yet committed is listed too.
        await copyFile(path.join(root, file), path.join(clone, file)).catch((error) => {
          if (error.code !== "ENOENT") throw error;
        });
      }),
    );
    await git(
      clone,
      ...["add", "--all", "--"],
      ...sources.filter((source) => listed.includes(`${source}/`) || listed.includes(source)),
    );
    await git(clone, "commit", "--quiet", "--allow-empty", "-m", "Start");
    const start = (await git(clone, "rev-parse", "HEAD")).trim();
    for (const id of [FIRST, SECOND]) {
      await git(clone, "checkout", "--quiet", "-b", id, start);
      await write(feature(id));
      await git(clone, "add", "--", ...Object.keys(feature(id)));
      await git(clone, "commit", "--quiet", "-m", id);
    }
    await git(clone, "merge", "--quiet", "--no-edit", FIRST).catch((error) => {
      assert.fail(
        `two features that each add a section and a declaration conflict: ${error.stdout}`,
      );
    });

    // The dependencies of this checkout, and the clone's own packages.
    await symlink(path.join(root, "node_modules"), path.join(clone, "node_modules"));
    for (const name of packages) {
      const modules = path.join(clone, "packages", name, "node_modules");
      await mkdir(path.join(modules, "@clockgrove"), { recursive: true });
      for (const other of packages)
        await symlink(
          path.join(clone, "packages", other),
          path.join(modules, "@clockgrove", other),
        );
      const own = path.join(root, "packages", name, "node_modules");
      for (const entry of await readdir(own))
        if (!entry.startsWith(".") && entry !== "@clockgrove")
          await symlink(path.join(own, entry), path.join(modules, entry));
    }
    for (const lists of ["feature-lists.mjs", "source-lists.mjs"])
      await run(process.execPath, [path.join(clone, "scripts", lists)]).catch((error) => {
        assert.fail(
          `nothing lists a feature's own files, so the world has neither: ${error.message.split("\n")[0]}`,
        );
      });
    await write({ "packages/kernel/src/merged.ts": typed });
    await writeFile(
      project,
      JSON.stringify({
        extends: "./tsconfig.base.json",
        compilerOptions: { noEmit: true, types: ["node"] },
        include: ["kernel", "world-pack-sdk", "domain"].map(
          (name) => `packages/${name}/src/**/*.ts`,
        ),
      }),
    );
    const compiled = await compile();
    assert.equal(compiled, "", `the merged features do not compile:\n${compiled}`);

    await write({ "packages/kernel/probe.mjs": probe });
    const bundle = path.join(scratch, "probe.mjs");
    await build({
      absWorkingDir: clone,
      entryPoints: ["packages/kernel/probe.mjs"],
      alias: {
        "@clockgrove/world-pack-sdk": path.join(clone, "packages/world-pack-sdk/src/index.ts"),
      },
      bundle: true,
      platform: "node",
      format: "esm",
      outfile: bundle,
      logLevel: "silent",
    });
    const { stdout } = await run(process.execPath, [
      bundle,
      path.join(root, "examples/world-packs/weather-rain-shelter.json"),
      path.join(root, "worlds/fixture/resources/policies/visitors.json"),
    ]);
    assert.deepEqual(JSON.parse(stdout), {
      acts: [
        ["gameId"],
        `game-${FIRST}`,
        `no-${FIRST}`,
        ["gameId"],
        `game-${SECOND}`,
        `no-${SECOND}`,
      ],
      saved: [5, 6],
      state: [11, 22],
      policy: [3, 4],
      refused: [
        `state.${FIRST} | state.${FIRST}: expected a count`,
        `state.${SECOND} | state.${SECOND}: expected a count`,
        `visitorPolicy.${SECOND} | expected a nonnegative safe integer`,
        "visitorPolicy.tallyhos | unknown field",
      ],
    });

    for (const id of [FIRST, SECOND]) {
      const doc = `packages/domain/docs/game-${id}.md`;
      assert.equal(await git(clone, "show", `HEAD:${doc}`), feature(id)[doc]);
    }
    const first = `packages/domain/src/game-options/${FIRST}.ts`;
    for (const [order, error] of [
      ["before lifecycle", /cyclic game order/u],
      ["after missing", /invalid game order/u],
    ]) {
      await write({ [first]: `// game-order: ${order}\n${feature(FIRST)[first]}` });
      await assert.rejects(
        run(process.execPath, [path.join(clone, "scripts/source-lists.mjs")]),
        error,
      );
    }
    await write({ [first]: feature(FIRST)[first] });

    // Distinct feature names keep one diagnostic from satisfying another omission.
    for (const [id, directory, before, after] of leftOut) {
      const file = `packages/${directory}/${id}.ts`;
      const text = feature(id)[file];
      const cut = text.replace(before, after);
      assert.notEqual(cut, text, `${file}: the planted defect needs ${before}`);
      await write({ [file]: cut });
    }
    await run(process.execPath, [path.join(clone, "scripts/feature-lists.mjs")]);
    const said = await compile();
    const diagnostics = said.split(/\r?\n(?=packages\/)/u);
    for (const [id, , before, , naming] of leftOut) {
      assert(
        diagnostics.some((message) => message.includes(id) && message.includes(naming)),
        `${id}: leaving ${before} out must be refused by name, not: ${said}`,
      );
    }
    console.log(
      `feature merges: ${FIRST} and ${SECOND} merge with no conflict and work together; ${leftOut.length} left-out parts refused by name`,
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await checkFeatureMerges(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
