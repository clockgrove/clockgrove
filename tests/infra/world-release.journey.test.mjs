// A world owns its environments, `production` included: admission needs the world to declare it and
// one required reviewer on its repository's GitHub environment; a release needs a qualified
// candidate, and its evidence record names the world, the pack version and the Clockgrove commit.
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { parse } from "yaml";
import {
  collectEvidence,
  recordCommand,
  root,
  validateEvidence,
} from "../../scripts/ci/evidence.mjs";
import {
  assertQualifiedCandidate,
  CLOCKGROVE_REPOSITORY,
  deploymentRecord,
} from "../../scripts/ci/world-release.mjs";
import { readWorld } from "../../scripts/world/repository.mjs";

const head = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: root,
  encoding: "utf8",
}).trim();
const scratch = await mkdtemp(path.join(os.tmpdir(), "clockgrove-release-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));

async function worldRepository(name, environments) {
  const dir = path.join(scratch, name);
  await mkdir(path.join(dir, "deploy/environments"), { recursive: true });
  await writeFile(path.join(dir, "manifest.json"), '{"id":"acme.harbour","version":"2.4.1"}');
  await writeFile(path.join(dir, "CLOCKGROVE_COMMIT"), `${head}\n`);
  for (const environment of environments)
    await writeFile(path.join(dir, `deploy/environments/${environment}.json`), "{}");
  return dir;
}

const reviewers = {
  id: 2,
  type: "required_reviewers",
  prevent_self_review: true,
  reviewers: [{ type: "User", reviewer: { id: 9 } }],
};
let rules = [];
const requests = [];
// Clockgrove's repository (clockgrove/clockgrove) holds the cut candidate's Quality run 7 and its
// evidence artifact 11; the world's repository (owner/world) holds its GitHub environments.
let qualityRun;
const qualified = () => ({
  path: ".github/workflows/quality.yml",
  event: "workflow_dispatch",
  head_branch: "main",
  head_repository: { full_name: "clockgrove/clockgrove" },
  conclusion: "success",
  status: "completed",
  run_attempt: 1,
  head_sha: head,
});
// Plain response bodies, so no value from a request selects a function to call.
const api = new Map(
  Object.entries({
    "/repos/clockgrove/clockgrove/branches/main": { commit: { sha: head } },
    [`/repos/clockgrove/clockgrove/compare/${head}...${head}`]: {
      status: "identical",
      merge_base_commit: { sha: head },
    },
    "/repos/clockgrove/clockgrove/actions/runs/7/attempts/1/jobs?per_page=100&page=1": {
      total_count: 1,
      jobs: [
        {
          name: "quality",
          conclusion: "success",
          started_at: "2026-12-20T10:00:00Z",
          completed_at: "2026-12-20T10:05:00Z",
        },
      ],
    },
    "/repos/clockgrove/clockgrove/actions/runs/7/attempts/2/jobs?per_page=100&page=1": {
      total_count: 1,
      jobs: [
        {
          name: "quality",
          conclusion: "success",
          started_at: "2026-12-20T11:00:00Z",
          completed_at: "2026-12-20T11:05:00Z",
        },
      ],
    },
  }),
);
const environmentPath = "/repos/owner/world/environments/production";
const qualityRunPath = "/repos/clockgrove/clockgrove/actions/runs/7";
const firstEvidence = {
  id: 11,
  name: "quality-evidence",
  expired: false,
  workflow_run: { head_sha: head },
  created_at: "2026-12-20T10:04:00Z",
};
let artifacts = [firstEvidence];
const server = createServer((request, response) => {
  requests.push(request.url);
  // The environment's protection rules and the Quality run change between tests, so their bodies
  // are built here under exact paths; every other answer is a fixed body from the Map.
  let body = api.get(request.url);
  if (request.url === environmentPath)
    body = { id: 1, name: "production", protection_rules: rules };
  if (request.url === qualityRunPath) body = qualityRun;
  if (request.url === `${qualityRunPath}/artifacts?per_page=100&page=1`)
    body = { total_count: artifacts.length, artifacts };
  // Like GitHub, the calling repository's workflow token reaches only that repository: Clockgrove's
  // runs and artifacts answer only the caller's token for Clockgrove's evidence.
  const token = request.url.startsWith("/repos/clockgrove/clockgrove/")
    ? "evidence-token"
    : "dummy";
  if (request.headers.authorization !== `Bearer ${token}`) body = undefined;
  response.statusCode = body ? 200 : 404;
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(body ?? {}));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
afterAll(() => new Promise((resolve) => server.close(resolve)));

// The world is named as its reusable-deploy caller names it: a directory relative to the calling
// repository's checkout (`scratch` here).
async function admit(world, { candidate = head, evidenceToken, artifact = "11" } = {}) {
  return selectCandidate(
    [
      "--admit-environment",
      "production",
      "--world",
      path.isAbsolute(world) ? path.relative(scratch, world) : world,
      "--world-root",
      scratch,
      "--candidate",
      candidate,
      "--quality-run",
      "7",
      ...(artifact === null ? [] : ["--artifact", artifact]),
    ],
    { evidenceToken },
  );
}

async function selectCandidate(args, { evidenceToken = "evidence-token" } = {}) {
  const output = path.join(scratch, `output-${requests.length}-${Math.random()}`);
  await writeFile(output, "");
  const child = spawn(process.execPath, ["scripts/ci/select-candidate.mjs", ...args], {
    cwd: root,
    env: {
      ...process.env,
      GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
      GITHUB_REPOSITORY: "owner/world",
      // A caller-supplied source is ignored: admission reads Clockgrove itself.
      CLOCKGROVE_REPOSITORY: "attacker/clockgrove",
      GITHUB_TOKEN: "dummy",
      CLOCKGROVE_EVIDENCE_TOKEN: evidenceToken,
      GITHUB_OUTPUT: output,
    },
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const code = await new Promise((resolve) => child.on("close", resolve));
  return { code, stderr, output: await readFile(output, "utf8") };
}

const environmentLookups = () => requests.filter((url) => url.startsWith("/repos/owner/world/"));

it("selects nothing without an admission mode: no repository-scoped release remains", async () => {
  requests.length = 0;
  const bare = await selectCandidate([]);
  expect(bare.code).toBe(2);
  expect(bare.stderr).toContain(
    "usage: select-candidate.mjs --admit-environment <name> ... | --admit-retirement <name> --world <dir>",
  );
  expect(bare.output).toBe("");
  expect(requests).toEqual([]);
});

it("admits production only for a world that declares it behind one required reviewer", async () => {
  qualityRun = qualified();
  const declaring = await worldRepository("declaring", ["production"]);
  rules = [reviewers];
  expect(await admit(declaring)).toMatchObject({
    code: 0,
    output: `environment=production\nworld=${declaring}\nartifact_id=11\n`,
  });
  expect(environmentLookups()).toEqual(["/repos/owner/world/environments/production"]);
  rules = [];
  const unapproved = await admit(declaring);
  expect(unapproved.code).not.toBe(0);
  expect(unapproved.stderr).toContain(
    "deployment admission: production required approval protection missing or ambiguous",
  );
  requests.length = 0;
  const refused = await admit(await worldRepository("undeclared", ["staging"]));
  expect(refused.stderr).toContain("deployment admission: acme.harbour does not enable production");
  expect(environmentLookups()).toEqual([]);
});

it("admits only the qualified candidate of Clockgrove's Quality run, before any environment lookup", async () => {
  rules = [reviewers];
  const declaring = await worldRepository("qualified", ["production"]);
  requests.length = 0;
  // A Quality run that did not pass, read from Clockgrove's repository rather than trusted from
  // the caller's inputs.
  qualityRun = { ...qualified(), conclusion: "failure" };
  const failed = await admit(declaring);
  expect(failed.code).not.toBe(0);
  expect(failed.stderr).toContain("candidate Quality run did not pass");
  expect(requests).toContain("/repos/clockgrove/clockgrove/actions/runs/7");
  // A candidate other than the run's commit.
  qualityRun = qualified();
  const other = await admit(declaring, { candidate: "c".repeat(40) });
  expect(other.code).not.toBe(0);
  expect(other.stderr).toContain("admission requires the exact qualified candidate");
  expect(environmentLookups()).toEqual([]);
});

it("admits the latest successful attempt's evidence by ID or automatically after a rerun", async ({
  onTestFinished,
}) => {
  rules = [reviewers];
  const world = await worldRepository("rerun", ["production"]);
  qualityRun = { ...qualified(), run_attempt: 2 };
  const latest = { ...firstEvidence, id: 12, created_at: "2026-12-20T11:04:00Z" };
  artifacts = [latest, firstEvidence];
  onTestFinished(() => {
    artifacts = [firstEvidence];
  });
  const accepted = { code: 0, output: `environment=production\nworld=${world}\nartifact_id=12\n` };
  expect(await admit(world, { artifact: "12" })).toMatchObject(accepted);
  expect(await admit(world, { artifact: null })).toMatchObject(accepted);
  artifacts.push({ ...latest, id: 13 });
  expect(await admit(world, { artifact: "12" })).toMatchObject(accepted);
  const ambiguous = await admit(world, { artifact: "" });
  expect(ambiguous).toMatchObject({ code: 1, output: "" });
  expect(ambiguous.stderr).toContain(
    "ambiguous quality-evidence artifacts in latest successful attempt",
  );
});

it("refuses evidence from a failed attempt and expired evidence without falling back", async ({
  onTestFinished,
}) => {
  rules = [reviewers];
  const world = await worldRepository("failed-attempt", ["production"]);
  qualityRun = { ...qualified(), conclusion: "failure" };
  expect((await admit(world)).stderr).toContain("candidate Quality run did not pass");
  qualityRun = { ...qualified(), run_attempt: 2 };
  artifacts = [
    firstEvidence,
    { ...firstEvidence, id: 12, created_at: "2026-12-20T11:04:00Z", expired: true },
  ];
  onTestFinished(() => {
    artifacts = [firstEvidence];
  });
  requests.length = 0;
  for (const [artifact, reason] of [
    ["11", "quality-evidence artifact is not from the latest successful attempt"],
    ["12", "quality-evidence artifact expired"],
    [null, "quality-evidence artifact expired"],
    ["13", "named artifact missing from Quality run"],
  ]) {
    const refused = await admit(world, { artifact });
    expect(refused).toMatchObject({ code: 1, output: "" });
    expect(refused.stderr).toContain(reason);
  }
  expect(environmentLookups()).toEqual([]);
});

// A world repository's own workflow token cannot read Clockgrove's Quality runs or download their
// evidence, so admission reads them only with the caller's CLOCKGROVE_EVIDENCE_TOKEN.
it("reads Clockgrove's qualification evidence with the caller's evidence token, not its workflow token", async () => {
  rules = [reviewers];
  qualityRun = qualified();
  const declaring = await worldRepository("tokened", ["production"]);
  requests.length = 0;
  const missing = await admit(declaring, { evidenceToken: "" });
  expect(missing.code).toBe(1);
  expect(missing.stderr).toContain("deployment admission: missing CLOCKGROVE_EVIDENCE_TOKEN");
  expect(missing.output).toBe("");
  expect(requests).toEqual([]);
  expect(await admit(declaring)).toMatchObject({ code: 0 });
  expect(requests).toContain(qualityRunPath);
  expect(environmentLookups()).toEqual([environmentPath]);
});

it("prints no compared value when it refuses a candidate", async () => {
  rules = [reviewers];
  qualityRun = qualified();
  const declaring = await worldRepository("masked", ["production"]);
  // The credential-shaped value of tests/infra/world-scope.journey.test.mjs, built at run time.
  const pasted = ["sk", "proj", "abcdefghijklmnopqrstuvwx"].join("-");
  const refused = await admit(declaring, { candidate: pasted });
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain(
    "deployment admission: admission requires the exact qualified candidate",
  );
  expect(refused.stderr).not.toContain(pasted);
  expect(refused.stderr).not.toContain(head);
});

// A caller's world names one directory one way, inside its own checkout: the deploy's concurrency
// group is keyed by that spelling, and only a world inside Clockgrove's checkout goes unpinned.
it("admits a world only by its one spelling inside the calling repository's checkout", async () => {
  rules = [reviewers];
  qualityRun = qualified();
  await worldRepository("spelled", ["production"]);
  await symlink(path.join(root, "worlds/fixture"), path.join(scratch, "linked"));
  for (const spelling of ["./spelled", "spelled/", "spelled//", "../spelled", "/spelled", ""]) {
    requests.length = 0;
    const refused = await admit(spelling || ".", {});
    expect(refused.code, spelling).not.toBe(0);
    expect(refused.output, spelling).toBe("");
    expect(environmentLookups(), spelling).toEqual([]);
  }
  for (const spelling of ["./spelled", "../repo/worlds/fixture"]) {
    const refused = await admit(spelling);
    expect(refused.stderr).toContain('must be "." or a normalized relative directory');
  }
  // A symbolic link is refused, whether it leads to Clockgrove's own fixture world outside the
  // caller's checkout or aliases the caller's own world inside it; only the real path is admitted.
  await symlink(path.join(scratch, "spelled"), path.join(scratch, "alias"));
  for (const spelling of ["linked", "alias"]) {
    const linked = await admit(spelling);
    expect(linked.code, spelling).not.toBe(0);
    expect(linked.stderr).toContain(
      `deployment admission: world ${spelling} passes through a symbolic link`,
    );
    expect(linked.output, spelling).toBe("");
  }
  expect(await admit("spelled")).toMatchObject({ code: 0 });
});

it("releases only a qualified candidate", () => {
  const qualified = {
    candidate: {
      commit: "a".repeat(40),
      tree: "b".repeat(40),
      clean: true,
      buildDigest: "sha256:1",
    },
    execution: { runId: "7", provider: "github-actions" },
    commands: [{ status: "passed" }],
    extensions: { missingCommands: ["test:runtime"] },
  };
  const expected = {
    candidate: "a".repeat(40),
    tree: "b".repeat(40),
    runId: "7",
  };
  expect(() => assertQualifiedCandidate(qualified, expected)).not.toThrow();
  expect(() =>
    assertQualifiedCandidate(
      { ...qualified, execution: { runId: "7", provider: "local" } },
      expected,
    ),
  ).toThrow("qualified candidate requires authenticated CI evidence");
  expect(() =>
    assertQualifiedCandidate({ ...qualified, commands: [{ status: "failed" }] }, expected),
  ).toThrow("required actual CI outcomes missing or failed");
});

it("records the world, its pack version and the Clockgrove commit with each deployment", async () => {
  const world = await readWorld(await worldRepository("recorded", ["production"]));
  const evidence = path.join(scratch, "evidence");
  await mkdir(evidence);
  await recordCommand(evidence, "node-version", ["node", "--version"]);
  const collected = await collectEvidence(evidence, {
    provider: "local",
    runId: null,
    runAttempt: null,
  });
  const buildDigest = `sha256:${"1".repeat(64)}`;
  const manifest = {
    ...collected,
    candidate: { ...collected.candidate, buildDigest },
    artifacts: collected.artifacts.map((artifact) => ({
      ...artifact,
      buildDigest,
    })),
  };
  const record = deploymentRecord(world, "production", manifest);
  expect(record).toEqual({
    environment: "production",
    world: { id: "acme.harbour", packVersion: "2.4.1" },
    clockgroveCommit: head,
    commit: head,
    buildDigest,
    status: "held",
    phases: [],
  });
  await expect(validateEvidence({ ...manifest, deployments: [record] })).resolves.toBeDefined();
  await expect(
    validateEvidence({
      ...manifest,
      deployments: [{ ...record, clockgroveCommit: "c".repeat(40) }],
    }),
  ).rejects.toThrow("deployment Clockgrove commit mismatch");
  const { world: _world, ...unnamed } = record;
  await expect(validateEvidence({ ...manifest, deployments: [unnamed] })).rejects.toThrow(
    "incomplete evidence manifest",
  );
}, 60_000);

// The reusable deploy takes the engine, its admission code and its candidate evidence from
// Clockgrove itself. A calling world repository picks only its world, environment and pin: no input
// names a repository, and every repository a step checks out or downloads evidence from is
// Clockgrove's, written as a literal rather than an expression a caller could fill.
it("deploys only Clockgrove's own engine and qualification evidence, whoever calls it", async () => {
  const workflow = parse(await readFile(path.join(root, ".github/workflows/deploy.yml"), "utf8"));
  const inputs = Object.keys(workflow.on.workflow_call.inputs);
  expect(inputs.filter((name) => /repo/iu.test(name))).toEqual([]);
  for (const job of Object.values(workflow.jobs)) {
    const steps = job.steps ?? [];
    // A job laid out for a calling world checks Clockgrove out into clockgrove/, beside it.
    const besideWorld = steps.some((step) => step.with?.path === "clockgrove");
    for (const step of steps) {
      for (const [, repository] of String(step.run ?? "").matchAll(
        /\brepos\/([^/\s"]+\/[^/\s"]+)/gu,
      ))
        expect(repository, step.name).toBe(CLOCKGROVE_REPOSITORY);
      const fetches = /^actions\/(checkout|download-artifact)@/u.exec(step.uses ?? "");
      if (!fetches) continue;
      const clockgrove =
        step.with?.path === "clockgrove" || (fetches[1] === "download-artifact" && besideWorld);
      if (clockgrove || step.with?.repository !== undefined)
        expect(step.with?.repository, step.name ?? step.uses).toBe(CLOCKGROVE_REPOSITORY);
    }
    for (const value of [job.env, ...steps.map((step) => step.env)].flatMap((env) =>
      Object.values(env ?? {}),
    ))
      expect(String(value)).not.toMatch(/inputs\.\w*repo/iu);
  }
});
