import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import Ajv from "ajv";
import { readTierList } from "../test-tiers.mjs";
import {
  buildWave6,
  cases,
  dependencyIssues,
  digest,
  nativeCaseReceipts,
  observationChecks,
  stages,
} from "./wave6-manifest.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const write = (file, value) =>
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
const candidate = () => ({
  commit: git("rev-parse", "HEAD"),
  tree: git("rev-parse", "HEAD^{tree}"),
  clean: git("status", "--porcelain", "--untracked-files=all") === "",
});
const initial = candidate();
const { values } = parseArgs({
  options: {
    out: { type: "string" },
    only: { type: "string" },
    "hosted-evidence": { type: "string" },
    assemble: { type: "boolean" },
    "native-file": { type: "string", multiple: true, default: [] },
    help: { type: "boolean" },
  },
});
if (values.help) {
  console.log(
    "pnpm qualify:wave6 [--out directory] [--only stage | --assemble] [--hosted-evidence directory] [--native-file apps/runtime/test/file.postgres.test.ts]\nStages: " +
      stages.join(", "),
  );
  process.exit(0);
}
assert.ok(!values.only || stages.includes(values.only), "Unknown Wave 6 evidence stage");
assert.ok(!(values.assemble && values.only), "Choose collection or assembly");
assert.ok(!values.assemble || values.out, "Assembly requires the evidence directory");
assert.ok(!values.only || values.out, "Incremental collection requires --out");
const out = path.resolve(values.out ?? path.join(root, ".qualification", `wave6-${Date.now()}`));
mkdirSync(out, { recursive: true, mode: 0o700 });
const tracked = new Set(git("ls-files").split("\n"));
// apps/runtime's tier entries: its test-tiers.json and each test file's own header.
const registry = readTierList(path.join(root, "apps/runtime"));
function validateExtraFiles(files) {
  assert.ok(Array.isArray(files));
  for (const f of files)
    assert.ok(
      tracked.has(f) &&
        f.startsWith("apps/runtime/test/") &&
        registry[f.slice("apps/runtime/".length)],
      "Extra evidence must come from a tracked registered runtime test",
    );
}
validateExtraFiles(values["native-file"]);
const caseFiles = (kind) => [
  ...new Set(
    Object.entries(cases)
      .filter(([id]) => (id === "teaching") === (kind === "teaching"))
      .flatMap(([, list]) => list.map((x) => x.file)),
  ),
];
const corpusPaths = {
  retrieval: "tests/evals/retrieval/corpus/corpus.json",
  consolidation: "tests/evals/consolidation/corpus/corpus.json",
  vector: "tests/evals/vector/corpus.json",
  learning: "apps/runtime/test/fixtures/elder-teaching-age.reference.json",
};
const corpora = Object.fromEntries(
  Object.entries(corpusPaths).map(([key, file]) => [
    key,
    digest(readFileSync(path.join(root, file))),
  ]),
);
const reference = json(path.join(root, "worlds/fixture/reference/runtime.json"));
const versions = {
  schemaTree: git("rev-parse", "HEAD:db/schema"),
  policyTree: git("rev-parse", "HEAD:worlds/fixture/reference/resources/policies"),
  fixturePack: json(path.join(root, "worlds/fixture/reference/manifest.json")).version,
  policyReferences: json(path.join(root, "worlds/fixture/reference/manifest.json")).policies.map(
    ({ id, version, sha256 }) => ({ id, version, sha256 }),
  ),
  modelRoutes: reference.model.aliases.map(({ alias, policyVersion, routes }) => ({
    alias,
    policyVersion,
    routes: routes.map(({ id }) => id),
  })),
  embeddingRouteSource: git("rev-parse", "HEAD:packages/model-gateway/src/aliases.ts"),
};

// These two local closures predate uniform merge-message closing trailers.
const historicalLandings = new Map([
  [540, "ab56cafe2db4ff8e609790dd0fd40b91a734d316"],
  [550, "e3affb13d25fb295489f36650a75f02fbab233e8"],
]);
function protectedLandings() {
  const common = git("merge-base", "HEAD", "origin/main");
  const history = new Set(git("rev-list", "--first-parent", common).split("\n"));
  return dependencyIssues.flatMap((issue) => {
    const previous = historicalLandings.get(issue);
    if (previous && history.has(previous)) return [{ issue, commit: previous }];
    const closing = `^[[:space:]]*(closes|fixes|resolves)[[:space:]]+(#|https://github.com/clockgrove/clockgrove/issues/)${issue}([^0-9]|$)`;
    const commit = git(
      "log",
      "--first-parent",
      "--regexp-ignore-case",
      "--extended-regexp",
      `--grep=${closing}`,
      "--format=%H",
      "--max-count=1",
      common,
    );
    return commit ? [{ issue, commit }] : [];
  });
}

function launch(args, dir, env, stdoutFile) {
  const log = openSync(path.join(dir, "runner.log"), "a", 0o600);
  const stdout = stdoutFile ? openSync(stdoutFile, "w", 0o600) : log;
  try {
    const start = Date.now();
    const result = spawnSync(args[0], args.slice(1), {
      cwd: root,
      env: { ...process.env, ...env },
      stdio: ["ignore", stdout, log],
    });
    return {
      program: args,
      exitCode: result.status,
      signal: result.signal,
      elapsedMs: Date.now() - start,
      ...(result.error ? { error: result.error.message } : {}),
    };
  } finally {
    if (stdout !== log) closeSync(stdout);
    closeSync(log);
  }
}
function localFile(rootDir, file) {
  assert.ok(
    file &&
      !file.includes("\\") &&
      !path.isAbsolute(file) &&
      file.split("/").every((part) => part !== "" && part !== ".." && part !== "."),
    "Invalid relative evidence path",
  );
  return path.join(rootDir, file);
}
function artifacts(dir) {
  const list = [];
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json") || entry.name === "receipt.json") continue;
    const file = path.relative(dir, path.join(entry.parentPath, entry.name));
    list.push({ file, sha256: digest(readFileSync(localFile(dir, file))) });
  }
  return list.sort((a, b) => a.file.localeCompare(b.file));
}
function registeredSteps(stage, dir, extraFiles) {
  const output = path.join(dir, "report.json");
  if (["retrieval", "consolidation", "learning", "vector"].includes(stage)) {
    return [
      {
        args: [
          "pnpm",
          "eval:memory",
          "--suite",
          stage,
          ...(stage === "vector" ? ["--hnsw"] : []),
          "--out",
          output,
        ],
        env:
          stage === "vector"
            ? { CLOCKGROVE_WAVE6_VECTOR_CASES: path.join(dir, "parent.json") }
            : stage === "learning"
              ? { CLOCKGROVE_WAVE6_EVIDENCE_DIR: path.join(dir, "observations") }
              : {},
      },
    ];
  }
  const required =
    stage === "privacy"
      ? [
          "apps/runtime/test/decision-cognition.journey.postgres.test.ts",
          "apps/runtime/test/actor-household.postgres.test.ts",
        ]
      : caseFiles(stage);
  const files = [...new Set([...required, ...extraFiles])].filter((file) => tracked.has(file));
  const argv =
    stage === "teaching"
      ? [
          "pnpm",
          "exec",
          "vitest",
          "run",
          "--root",
          "packages/kernel",
          "--config",
          "vitest.config.ts",
          ...files.map((f) => f.replace(/^packages\/kernel\//u, "")),
        ]
      : ["pnpm", "run", "test:runtime", ...files];
  const steps = [
    {
      args: [
        ...argv,
        "--reporter=default",
        "--reporter=json",
        `--outputFile.json=${path.join(dir, "parent.json")}`,
      ],
      env: {
        ...(stage === "native"
          ? { CLOCKGROVE_WAVE6_NATIVE_CASE_RESULTS: dir }
          : { CLOCKGROVE_WAVE4_CHILD_RESULTS: dir }),
        CLOCKGROVE_WAVE6_REPLAY_REPORT: path.join(dir, "replay.json"),
        CLOCKGROVE_WAVE6_EVIDENCE_DIR: path.join(dir, "observations"),
      },
    },
  ];
  if (stage === "privacy")
    steps.push({
      args: ["node", "scripts/ci/wave6-inspector-privacy.mjs", dir],
      env: {},
      stdout: output,
    });
  return steps;
}
function collect(stage) {
  const dir = path.join(out, stage);
  assert.ok(!existsSync(dir), `Unfinished capture at ${dir}. Use a fresh --out directory.`);
  mkdirSync(dir, { mode: 0o700 });
  mkdirSync(path.join(dir, "observations"), { mode: 0o700 });
  const runStart = candidate();
  const extraFiles = stage === "native" ? values["native-file"] : [];
  const runs = registeredSteps(stage, dir, extraFiles).map(({ args, env, stdout }) =>
    launch(args, dir, env, stdout),
  );
  const end = candidate();
  const stable =
    runStart.clean && end.clean && end.commit === runStart.commit && end.tree === runStart.tree;
  write(path.join(dir, "receipt.tmp"), {
    formatVersion: 1,
    stage,
    candidate: runStart,
    directory: dir,
    stable,
    runs,
    extraFiles,
    artifacts: artifacts(dir),
  });
  renameSync(path.join(dir, "receipt.tmp"), path.join(dir, "receipt.json"));
  console.log(
    `${stage}: ${stable && runs.every((run) => run.exitCode === 0) ? "completed" : "incomplete"}`,
  );
}
function readCases(dir, files) {
  const receipts = [];
  if (!files.includes("parent.json")) return receipts;
  const parent = json(localFile(dir, "parent.json"));
  for (const outer of parent.testResults ?? []) {
    const rel = path.isAbsolute(outer.name) ? path.relative(root, outer.name) : outer.name;
    const prefix = `${rel.replaceAll("/", "-")}-`;
    const related = files.filter(
      (file) =>
        file.startsWith(prefix) &&
        (file.endsWith(".results.json") || file.endsWith(".native-cases.json")),
    );
    receipts.push(
      ...nativeCaseReceipts(
        outer,
        rel,
        related.map((file) => json(localFile(dir, file))),
      ),
    );
  }
  return receipts;
}
function loadStage(stage) {
  const dir = path.join(out, stage),
    r = json(path.join(dir, "receipt.json"));
  assert.ok(
    r.formatVersion === 1 &&
      r.stage === stage &&
      r.stable &&
      r.candidate.clean &&
      r.candidate.commit === initial.commit &&
      r.candidate.tree === initial.tree,
    "Wrong source or dirty capture",
  );
  assert.ok(path.isAbsolute(r.directory), "Missing original evidence directory");
  validateExtraFiles(r.extraFiles);
  assert.ok(stage === "native" || r.extraFiles.length === 0);
  assert.deepEqual(
    r.runs.map((run) => run.program),
    registeredSteps(stage, r.directory, r.extraFiles).map((step) => step.args),
    "Runner command differs from the registered stage",
  );
  const completed = r.runs.every((run) => run.exitCode === 0 && run.signal == null);
  assert.deepEqual(artifacts(dir), r.artifacts, "Evidence contents changed");
  const files = r.artifacts.map((x) => x.file);
  const packet = {
    completed,
    artifacts: {
      receipt: digest(readFileSync(path.join(dir, "receipt.json"))),
      files: r.artifacts,
      outcomes: r.runs.map(({ exitCode, signal }) => ({ exitCode, signal })),
      elapsedMs: r.runs.reduce((sum, x) => sum + x.elapsedMs, 0),
    },
  };
  if (stage === "native" || stage === "teaching") {
    packet.cases = readCases(dir, files);
    if (files.includes("replay.json")) packet.replay = json(path.join(dir, "replay.json"));
  } else {
    if (files.includes("report.json")) packet.report = json(path.join(dir, "report.json"));
    if (stage === "vector") packet.cases = readCases(dir, files);
  }
  packet.observations = {};
  for (const key of Object.keys(observationChecks)) {
    const fragments = files.filter(
      (file) =>
        file === `observations/${key}.json` ||
        (file.startsWith(`observations/${key}.`) && file.endsWith(".json")),
    );
    if (fragments.length)
      packet.observations[key] = fragments.map((file) => json(localFile(dir, file)));
  }
  return packet;
}

if (!values.assemble) {
  assert.ok(initial.clean, "Commit the candidate before collecting native evidence");
  for (const stage of values.only ? [values.only] : stages) {
    if (existsSync(path.join(out, stage, "receipt.json"))) continue;
    collect(stage);
  }
}
const packets = {},
  errors = {};
for (const stage of stages) {
  try {
    packets[stage] = loadStage(stage);
  } catch (e) {
    errors[stage] = e.code === "ENOENT" ? "No completed capture" : e.message;
  }
}
const manifest = await buildWave6(
  {
    candidate: initial,
    versions,
    landings: protectedLandings(),
    packets,
    errors,
    corpora,
  },
  values["hosted-evidence"],
);
const validate = new Ajv({ strict: false }).compile(
  json(path.join(root, "schemas/wave6-qualification.schema.json")),
);
assert.ok(validate(manifest), JSON.stringify(validate.errors));
const temp = path.join(out, `manifest-${process.pid}.tmp`);
write(temp, manifest);
renameSync(temp, path.join(out, "manifest.json"));
console.log(
  `Wave 6 ${manifest.decision}. ${manifest.incomplete.length} missing or failed checks. Manifest: ${path.join(out, "manifest.json")}`,
);
if (manifest.incomplete.length) console.log(manifest.incomplete.join(", "));
process.exitCode = manifest.decision === "qualified" ? 0 : 1;
