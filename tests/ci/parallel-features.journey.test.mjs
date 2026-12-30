// test-tier: 0
// test-seconds: 15
// test-claim: Two branches that each add a visitor family, visit rules, events and exports that
//   other packages use, under neighbouring names, merge without a conflict into a tree that has both
import { execFile, execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, expect, it } from "vitest";

const repository = path.resolve(import.meta.dirname, "../..");
const scratch = mkdtempSync(path.join(tmpdir(), "parallel-features-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const clone = path.join(scratch, "clone");
// What a feature's code, schema and checks are in; the rest of the checkout is left out.
const PARTS = [
  "apps/runtime/src",
  "db",
  "docs/protocols/mcp/play",
  "package.json",
  "packages",
  "scripts",
  "tsconfig.base.json",
];
const environment = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
);
const git = (cwd, ...args) =>
  execFileSync(
    "git",
    [
      ...["user.name=feature", "user.email=test@example.invalid", "commit.gpgsign=false"],
      "core.hooksPath=/dev/null",
    ]
      .flatMap((setting) => ["-c", setting])
      .concat(args),
    { cwd, encoding: "utf8", env: environment, maxBuffer: 64 * 1024 * 1024 },
  );

const write = (file, text) => {
  mkdirSync(path.dirname(path.join(clone, file)), { recursive: true });
  writeFileSync(path.join(clone, file), text);
};

/** Enters `line` in its place among its `kin` in `file`, where a checkout keeps such a list by hand. */
function enter(file, kin, line) {
  if (!existsSync(path.join(clone, file))) return;
  const lines = readFileSync(path.join(clone, file), "utf8").split("\n");
  const listed = lines.flatMap((each, at) => (kin.test(each) ? [at] : []));
  if (listed.length < 2) return;
  const before = listed.filter((at) => lines[at] < line).at(-1) ?? listed[0] - 1;
  write(file, lines.toSpliced(before + 1, 0, line).join("\n"));
}

/** What a feature adds: a family `id` whose acts record `begun` and `done`, and its exports. */
function addFeature({ id, begun, done, minute }) {
  const Name = id[0].toUpperCase() + id.slice(1);
  write(
    `packages/domain/src/${id}-limits.ts`,
    `// package-export: *\n\nexport const MOST_${id.toUpperCase()} = 3;\n`,
  );
  write(
    `packages/kernel/src/${id}-rules.ts`,
    `import { MOST_${id.toUpperCase()} } from "@clockgrove/domain";

// package-export
export const may${Name} = (times: number) => times < MOST_${id.toUpperCase()};
`,
  );
  const rules = "packages/application/src/world-command";
  write(
    `${rules}/checks/${id}.ts`,
    `import type { VisitCheck } from "../visit-rule.js";
const check: VisitCheck = ({locked}) => locked.visitorAnchor === "${id}"
  ? {code: "closed", reason: "${id}"} : undefined;
export default check;
`,
  );
  write(
    `${rules}/reads/${id}.ts`,
    `import type { VisitRead } from "../visit-rule.js";
const read: VisitRead = (_, place) => { place.named.add("${id}"); };
export default read;
`,
  );
  write(
    `${rules}/policies/${id}.ts`,
    `import type { VisitPolicy } from "../visit-rule.js";
const apply: VisitPolicy = policy => ({...policy, entrySpaceId: policy.entrySpaceId + "/${id}"});
export default apply;
`,
  );
  const declared = (kind, member) =>
    `declare module "../family.js" {\n  interface ${kind} {\n    ${id}: ${member};\n  }\n}\n`;
  const families = {
    "packages/kernel/src/visitor": `import type { VisitorFamily } from "../family.js";

${declared("VisitorFamilies", "true")}
export const ${id}Family: VisitorFamily<"${id}"> = { id: "${id}", lengths: {} };
`,
    "packages/application/src/visitor": `import { may${Name} } from "@clockgrove/kernel";
import type { VisitorFamily } from "../family.js";
import { refused } from "../act.js";
import { offersFrom } from "../offers.js";
import { holdsOnly, joined } from "../reading.js";

${declared("VisitorFamilies", "{ readonly times: number }")}
export const ${id}Family: VisitorFamily<"${id}"> = {
  id: "${id}",
  commands: ["${begun}"],
  events: ["${begun}", "${done}"],
  perceivedEvents: ["${begun}"],
  decode: ({ payload }) =>
    holdsOnly(payload) && may${Name}(1) ? joined({ times: 1 }) : undefined,
  offers: offersFrom(() => []),
  reads: () => ({}),
  run: (act) => refused({code: "entry", reason: act.policy.entrySpaceId}),
  replay: { "${done}": (state) => state },
};
`,
    "apps/runtime/src/guest-tools": `import type { GuestFamily } from "../family.js";

${declared("GuestFamilies", "true")}
export const ${id}GuestFamily: GuestFamily<"${id}"> = { id: "${id}" };
`,
    "apps/runtime/src/visitor-looks": `import type { LookFamily } from "../family.js";

${declared("LookFamilies", "true")}
export const ${id}LookFamily: LookFamily<"${id}"> = { id: "${id}" };
`,
  };
  for (const [root, text] of Object.entries(families)) {
    write(`${root}/families/${id}.ts`, text);
    enter(
      `${root}/families.ts`,
      /^export \* from "\.\/families\//u,
      `export * from "./families/${id}.js";`,
    );
  }
  const modules = /^export \* from "\.\/(?!.*\.list\.js")/u;
  enter("packages/domain/src/index.ts", modules, `export * from "./${id}-limits.js";`);
  enter("packages/kernel/src/index.ts", modules, `export * from "./${id}-rules.js";`);

  const rows = [
    `INSERT INTO clockgrove.event_type_uses (event_type, use) VALUES ('${begun}', 'perceived'), ('${begun}', 'recalled');\n`,
    `INSERT INTO clockgrove.event_type_uses (event_type, use) VALUES ('${done}', 'replayed');\n`,
  ];
  for (const [at, type] of [begun, done].entries()) {
    write(`db/schema/03_journal_event_${type}.sql`, rows[at]);
    // The kernel's own event types and reducers are entered here too.
    write(`packages/simulator/engine-list/${type}.txt`, `event ${type} 1\nreducer ${type} 1\n`);
    enter("packages/simulator/engine-list.txt", /^event /u, `event ${type} 1`);
    enter("db/schema/03_journal.sql", /^ {8}'[\w.-]+',$/u, `        '${type}',`);
  }
  write(`db/migrations/2026122500${minute}-${id}.sql`, rows.join(""));
}

const features = [
  { id: "humming", begun: "visitor.hum", done: "visitor.hummed", minute: "01" },
  { id: "hushing", begun: "visitor.hush", done: "visitor.hushed", minute: "02" },
];

it("merges two features built side by side, whichever is first", { timeout: 120_000 }, async () => {
  git(scratch, "clone", "--quiet", "--shared", "--no-checkout", repository, clone);
  // This checkout as it stands, committed or not, is the commit both branches start from.
  const held = git(
    repository,
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
    ...PARTS,
  )
    .split("\0")
    .filter((file) => file && existsSync(path.join(repository, file)));
  for (const file of new Set(held))
    cpSync(path.join(repository, file), path.join(clone, file), { verbatimSymlinks: true });
  git(clone, "add", "--all");
  git(clone, "commit", "--quiet", "--no-verify", "-m", "start");
  const start = git(clone, "rev-parse", "HEAD").trim();
  for (const feature of features) {
    git(clone, "checkout", "--quiet", "-b", feature.id, start);
    addFeature(feature);
    git(clone, "add", "--all");
    git(clone, "commit", "--quiet", "--no-verify", "-m", feature.id);
  }

  const merge = (onto, other) => {
    git(clone, "checkout", "--quiet", "--detach", onto);
    try {
      git(clone, "merge", "--quiet", "--no-edit", other);
    } catch {
      return git(clone, "diff", "--name-only", "--diff-filter=U").trim().split("\n");
    }
    return git(clone, "rev-parse", "HEAD^{tree}").trim();
  };
  const tree = merge("humming", "hushing");
  expect(tree, "the files the two features conflict in").toEqual(expect.any(String));
  expect(merge("hushing", "humming")).toBe(tree);

  // The merged tree has both features, by the repository's own checks and by what it loads.
  symlinkSync(path.join(repository, "node_modules"), path.join(clone, "node_modules"));
  for (const directory of [
    "apps/runtime",
    ...readdirSync(path.join(clone, "packages")).map((name) => `packages/${name}`),
  ])
    if (existsSync(path.join(repository, directory, "node_modules")))
      cpSync(
        path.join(repository, directory, "node_modules"),
        path.join(clone, directory, "node_modules"),
        {
          recursive: true,
          verbatimSymlinks: true,
          filter: (source) => !path.basename(source).startsWith("."),
        },
      );
  const probe = `
    await import("./packages/simulator/cli/typescript-hooks.mjs");
    const { VISITOR_REPLAYED_TYPES, VISITOR_PERCEIVED_TYPES } = await import("./packages/application/src/index.ts");
    const kernel = await import("./packages/kernel/src/index.ts");
    const { guestFamilies } = await import("./apps/runtime/src/guest-tools/listed-families.ts");
    // As the runtime does: its registry first, which the families' own files import from.
    await import("./apps/runtime/src/visitor-looks/registered.ts");
    const looks = await import("./apps/runtime/src/visitor-looks/families.list.ts");
    const {visitorPlace, runVisit} = await import("./packages/application/src/world-command/visit.ts");
    const {hummingFamily} = await import("./packages/application/src/visitor/families.list.ts");
    const visit = {
      admitted: {family: hummingFamily, decide: () => ({ok: true, spaceId: "hall", times: 1})},
      installed: {policy: {entrySpaceId: "hall", spaces: [], entities: []}},
    };
    const request = {
      command: {type: "visitor.hum", commandId: "hum", payload: {}},
      authorityDecision: {inputs: {personaId: "guest"}}, authorization: {principalId: "guest"},
    };
    const act = (visitorAnchor, choice = {}) => runVisit({...visit,...choice}, request, {visitorAnchor},
      {}, {policy: {}}, {entities: []}, {burning: []}, undefined, false).stableResult.refusal;
    const invited = {spaceId: "hall", personaIds: ["guest"]};
    console.log(JSON.stringify({
      refusals: [act("humming"), act("hushing"), act("hall"), act("hall", {from: "away", invited}), act("hall", {invited})],
      named: visitorPlace(visit, request, {}, {}, {}).named,
      types: [...VISITOR_PERCEIVED_TYPES, ...VISITOR_REPLAYED_TYPES].filter((type) => type.startsWith("visitor.hu")),
      exports: [kernel.mayHumming(2), kernel.mayHushing(3)],
      kernel: Object.keys(kernel).filter((name) => /^hu.*Family$/u.test(name)),
      guests: guestFamilies.map(({ id }) => id).filter((id) => id.startsWith("hu")),
      looks: Object.keys(looks).filter((name) => name.startsWith("hu")),
    }));`;
  const run = (...args) =>
    promisify(execFile)(process.execPath, args, { cwd: clone, env: environment });
  const [{ stdout }] = await Promise.all([
    run("--input-type=module", "-e", probe),
    run("scripts/check-visitor-families.mjs"),
    run("scripts/check-feature-lists.mjs"),
  ]);
  expect(JSON.parse(stdout)).toEqual({
    refusals: [
      { code: "closed", path: "payload", reason: "humming" },
      { code: "closed", path: "payload", reason: "hushing" },
      { code: "entry", path: "payload", reason: "hall/humming/hushing" },
      {
        code: "scene-changed",
        path: "payload",
        reason: "You have moved on since you said that. Say it again if you still mean it.",
      },
      {
        code: "scene-changed",
        path: "payload",
        reason:
          "Who is invited there has changed since you said that. Say it again if you still mean it.",
      },
    ],
    named: ["humming", "hushing"],
    types: ["visitor.hum", "visitor.hush", "visitor.hummed", "visitor.hushed"],
    exports: [true, false],
    kernel: ["hummingFamily", "hushingFamily"],
    guests: ["humming", "hushing"],
    looks: ["hummingLookFamily", "hushingLookFamily"],
  });

  const file = "packages/application/src/world-command/policies/humming.ts";
  const original = readFileSync(path.join(clone, file), "utf8");
  write(file, "// visit-after: hushing\n" + original);
  const reversed = await run("--input-type=module", "-e", probe);
  expect(JSON.parse(reversed.stdout).refusals[2].reason).toBe("hall/hushing/humming");
  write(file, "// visit-after: hushing\n// visit-before: hushing\n" + original);
  await expect(run("scripts/source-lists.mjs")).rejects.toThrow("policies: cyclic visit rules");
  write(file, "// visit-before: absent\n" + original);
  await expect(run("scripts/source-lists.mjs")).rejects.toThrow(
    "policies/humming: invalid dependency",
  );
});
