import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import Ajv from "ajv";
import { validateSoakReport } from "../../packages/testkit/src/soak/report.mjs";

import { readProductRubric, validateProductReport } from "../product-eval/report.mjs";

import { hostedQualification } from "./wave8-hosted.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const read = (file) => readFile(path.resolve(root, file));
const json = async (file) => JSON.parse(await read(file));
const hash = async (file) =>
  createHash("sha256")
    .update(await read(file))
    .digest("hex");

async function validate(file, data) {
  const check = new Ajv({ allErrors: true }).compile(await json(file));
  assert.ok(check(data), JSON.stringify(check.errors));
}

async function inputs(declaration) {
  const packs = [];
  for (const directory of [
    "worlds/fixture/reference",
    ...declaration.scenarios.find((s) => s.packs).packs,
  ]) {
    const file = path.join(directory, "manifest.json");
    const { id, version, schemaVersion, policies } = await json(file);
    packs.push({ id, version, schemaVersion, policies, sha256: await hash(file) });
  }
  const scenarios = [];
  const matrix = await json("tests/ci/scenario-matrix.json");
  assert.deepEqual(
    matrix.scenarios.map((s) => s.id),
    declaration.scenarios.map((s) => s.id),
  );
  for (const {
    id,
    seeds,
    scenario = "worlds/fixture/scenarios/neutral-conformance.json",
    golden = "worlds/fixture/goldens/neutral-conformance.json",
  } of declaration.scenarios) {
    scenarios.push({
      id,
      seeds,
      scenario,
      golden,
      scenarioHash: await hash(scenario),
      goldenHash: await hash(golden),
    });
  }
  const schema = execFileSync("git", ["rev-parse", "HEAD:db/schema"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  return {
    scenarios,
    versions: {
      packs,
      schema,
      models: declaration.routes.map(({ id, model }) => ({ id, model: model ?? "off" })),
      entry: await hash("tests/ci/wave8-entry.json"),
      matrix: await hash("tests/ci/scenario-matrix.json"),
      evaluation: await hash("tests/evals/product/rubric.json"),
    },
  };
}

async function northStar(out, declaration) {
  const traces = {};
  const faults = {};
  for (const route of ["scripted", "model-off"]) {
    const scripted = route === "scripted";
    const trace = await json(path.join(out, "traces", `${route}.json`));
    await validate(
      `tests/e2e/north-star/${scripted ? "manifest" : "model-off"}.schema.json`,
      trace,
    );
    const fault = await json(path.join(out, "traces", `${route}-faults.json`));
    assert.equal(fault.route, `${route}-faults`);
    if (scripted) assert.deepEqual(fault.scope, trace.scope);
    else assert.equal(fault.scope.timelineId, trace.timelineId);
    const expected = scripted
      ? [
          ...declaration.failurePoints
            .map((p) => p.id)
            .filter((id) => !["Worker/DO deploy", "asset failure"].includes(id)),
          "owner restart",
          "socket delivery-ledger loss",
        ]
      : ["browser context loss"];
    const local = fault.failurePoints.filter((p) => p.status === "new");
    assert.deepEqual(local.map((p) => p.id).sort(), expected.sort());
    assert.ok(local.every((p) => p.injection?.file && p.injection.test));
    assert.deepEqual(
      fault.failurePoints.filter((p) => p.status !== "new"),
      [{ id: "Worker/DO deploy", status: "hosted-pending" }],
    );
    assert.deepEqual(fault.clientScope, ["asset failure"]);
    traces[route] = trace;
    faults[route] = fault;
  }
  return { traces, faults };
}

async function soakEvidence(out) {
  const directory = path.join(out, "soak");
  const manifest = await json(path.join(directory, "manifest.json"));
  assert.equal(manifest.status, "passed");
  assert.equal(manifest.horizonDays, 365);
  assert.deepEqual(manifest.cells.map((c) => `${c.engine}/${c.route}`).sort(), [
    "native/off",
    "native/scripted",
    "scenario/off",
    "scenario/scripted",
  ]);
  // Full daily and monthly samples remain alongside the manifest. Yearly totals
  // preserve the ecology and cost measurements without duplicating the archive.
  for (const cell of manifest.cells) {
    const file = path.join(directory, cell.report);
    const report = validateSoakReport((await json(file)).report);
    for (const key of ["engine", "route", "status"]) assert.equal(report[key], cell[key]);
    assert.equal(report.status, "passed");
    assert.equal(report.horizonDays, manifest.horizonDays);
    cell.sha256 = await hash(file);
    cell.seed = report.seed;
    cell.year = report.samples.filter((sample) => sample.period.kind === "year");
    assert.ok(cell.year.length);
  }
  return manifest;
}

export function exitLines(commands, report, hosted = { status: "pending" }) {
  const local = (line, ...proofs) => ({
    line,
    proofs,
    status: proofs.every((key) => commands[key]?.status === "passed") ? "passed" : "failed",
  });
  const pending = (line) => ({ line, status: "pending", issue: 951 });
  const staging = (line) =>
    hosted.status === "passed" ? { line, status: "passed" } : pending(line);
  const downstream = (line) => ({
    line,
    status: "downstream",
  });
  const text = local(
    "Observe, converse, investigate, influence and return in text",
    "test:a11y",
    "test:summaries",
    "eval:product",
  );
  if (text.status === "passed") {
    const observations = report.items.flatMap((item) => item.measures?.textJourneys ?? []);
    const incomplete = ["observe", "converse", "investigate", "influence", "return"].filter(
      (name) => !observations.find(({ journey }) => journey === name)?.completed,
    );
    if (incomplete.length) {
      text.status = "incomplete";
      text.incompleteJourneys = incomplete;
    }
  }
  const chain = "test:e2e:north-star";
  return [
    { line: "Neighborhood prerequisites and qualification merged", status: "pending", issue: 950 },
    downstream("green-lake-yard@1 import and run"),
    downstream("Pinned reference demo manifest"),
    local("Fixture platform manifest and neutrality", "test:scenarios", "conformance"),
    downstream("Living yard composition and original assets"),
    text,
    local(
      "Lifecycle, household, ecology, rules and model-off routines",
      "test:lifecycle",
      "test:social",
      "test:ecology",
      "test:soak",
      chain,
    ),
    local("Away summaries", "test:summaries"),
    local("Four grounded interaction modes", "test:conversations"),
    local("Scripted and model-off north-star chain", chain),
    staging("Production-demo route"),
    staging("Live observation feed and MCP lookup"),
    local("Learned document revision, policy reuse, fallback and control trace", chain),
    local("All ten local scenarios", "test:scenarios"),
    staging("All ten deployed paths"),
    local("Field guide, verification, next edition and counterfactual Why", chain, "test:social"),
    local("Guide disclosure, isolation and replay", chain, "test:scenarios"),
    local(
      "Two clients, privacy, replay, branch, hibernation and local faults",
      chain,
      "test:scenarios",
    ),
    staging("Worker/DO deploy"),
    downstream("Visual, audio, performance and responsive gates"),
    local("Text parity and accessibility", "test:a11y"),
    local("Scripted product evaluation", "eval:product"),
    downstream("Demo thresholds and human assessment"),
    pending("Main deployment and clean setup"),
    staging("qualify:wave8:staging"),
  ];
}

export async function writeWave8Manifest({
  commit,
  out,
  declaration,
  commands,
  hostedStartEvidence,
  hostedEvidence,
}) {
  const hosted = await hostedQualification(
    commit,
    declaration.scenarios,
    hostedStartEvidence,
    hostedEvidence,
  );
  const { versions, scenarios } = await inputs(declaration);
  const passed = (name) => commands[name]?.status === "passed";
  const report = passed("eval:product")
    ? await json(`.qualification/product/${commit}/report.json`)
    : null;
  if (report) {
    validateProductReport(report, await readProductRubric());
    assert.equal(report.candidate, commit);
    assert.equal(report.rubricHash, versions.evaluation);
  }
  const checklist = exitLines(commands, report, hosted);
  const manifest = {
    manifestVersion: 1,
    candidate: { commit },
    versions,
    scenarios,
    commands,
    northStar: passed("test:e2e:north-star") ? await northStar(out, declaration) : null,
    soak: passed("test:soak") ? await soakEvidence(out) : null,
    textParity: {
      status: commands["test:a11y"].status,
      suite: (await json("package.json")).scripts["test:a11y"],
    },
    productEvaluation: report,
    hostedQualification: hosted,
    checklist,
    limitations: [
      "Local suites use captured observations and research. Human assessment remains pending.",
      "Client assets and visual evidence belong to the downstream demo repository.",
    ],
    deviations: hosted.status === "passed" ? [] : ["No hosted Wave 8 evidence supplied."],
    exitDecision: checklist.some((row) => row.status === "failed")
      ? "not-qualified"
      : "qualified-locally",
  };
  await validate("schemas/wave8-evidence-manifest.schema.json", manifest);
  await writeFile(path.join(out, "wave8-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, {
    mode: 0o600,
    flag: "wx",
  });
  return manifest;
}
