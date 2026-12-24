// The Wave 3 evidence manifest claims no more than its evidence shows: receipts pass only the items
// they prove, native-owner runs are compared with the committed goldens, and the validator refuses a
// hosted item marked passed or relabelled, an exit decision that does not follow the checklist, a
// receipt whose candidate or log digest does not match, scenario parity its runs do not show and a
// fault matrix with a dropped or forged case.
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { digest } from "../../scripts/ci/evidence.mjs";
import foodPublic from "../../scripts/ci/food-public-command-reference.json" with { type: "json" };
import { hostedRecord, writeHostedEvidence } from "../../scripts/ci/hosted-qualification.mjs";
import { loadCurvesResult } from "../../scripts/ci/qualify-wave3-load-curves.mjs";
import {
  buildWave3Manifest,
  LOAD_CURVES,
  RECEIPTS,
  validateWave3Manifest,
} from "../../scripts/ci/qualify-wave3-manifest.mjs";
import {
  observedPlacement,
  platformMeasurement,
  verifyProbeWindow,
} from "../../scripts/ci/qualify-wave3-platform.mjs";
import checklist from "../../scripts/ci/wave3-exit-checklist.json" with { type: "json" };
import { deployableWorldPackDirectories } from "../../scripts/ci/world-packs.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
let directory;

async function writeReceipt(
  name,
  command,
  log = `${name} ok\n`,
  commit = git("rev-parse", "HEAD"),
) {
  await writeFile(path.join(directory, `${name}.log`), log);
  await writeFile(
    path.join(directory, `${name}.result.json`),
    JSON.stringify({
      ...{ commit, tree: git("rev-parse", "HEAD^{tree}"), usage: null, command, exitCode: 0 },
      ...{ status: "passed", signal: null, errorCode: null, outputDigest: digest(log) },
    }),
  );
}

/** The test:long-run log lines native-parity.long-run.test.ts prints through Turbo, per golden and soak run. */
async function nativeLog(hash = (golden) => golden) {
  const lines = [];
  for (const pack of await deployableWorldPackDirectories(root)) {
    for (const name of await readdir(path.join(root, "worlds", pack, "goldens")))
      for (const run of JSON.parse(
        await readFile(path.join(root, "worlds", pack, "goldens", name), "utf8"),
      ).runs) {
        const id = `${pack}/${name.slice(0, -5)}:${run.name}`;
        lines.push([
          id,
          hash(id === foodPublic.run ? foodPublic.finalStateHash : run.finalStateHash),
        ]);
      }
    for (const plan of ["main", "aggregate"])
      lines.push([`${pack}/long-run-30-days:${plan}`, digest(`${pack}/${plan}`)]);
  }
  return lines
    .map(
      ([id, actual], index) =>
        `@clockgrove/runtime:test:long-run: ${index === 0 ? "running bootstrap script ... " : ""}native-owner ${id === foodPublic.run ? "public-command parity" : "parity"} ${id}: match actual ${actual} expected ${actual} (4 commands, 0 continuation chunks, 0 retries, 1 restarts, 9 ms)\n`,
    )
    .join("");
}

beforeAll(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "clockgrove-wave3-manifest-test-"));
  for (const [name, command] of RECEIPTS) await writeReceipt(name, command);
});
afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

const build = (hostedDirectory) =>
  buildWave3Manifest({
    root,
    qualificationDirectory: directory,
    hostedDirectory,
    loadCurveDirectory: directory,
    execution: { provider: "local", runId: null, runAttempt: null },
    schema: { hash: digest("schema"), method: "test", postgres: "18.6" },
  });
const hostedCases = [
  {
    row: "DO creation, eviction, restart, local migration, and deployment",
    case: "Cloudflare eviction and deployment of a Durable Object",
    item: "DO placement, eviction/restart, deployment, and hibernation metadata",
    disposition: "hosted",
  },
  {
    row: "Hyperdrive connection refusal, interruption, latency, and pool reuse",
    case: "Hyperdrive latency and pool reuse",
    item: "Hyperdrive interruptions/pooling",
    disposition: "hosted",
  },
  {
    row: "stale routing epoch and namespace version",
    case: "an instance under a superseded route-name version after a Cloudflare deployment",
    item: "Workers RPC and namespace migration behavior",
    disposition: "hosted",
  },
  {
    row: "Workflow step crash, retry, cancel, deploy, and result reconciliation",
    case: "Cloudflare Workflow deployment compatibility",
    item: "Workflow replay/wait/cancel/deployment compatibility",
    disposition: "hosted",
  },
];
const hostedFaults = (manifest) =>
  manifest.faults.cases.filter((entry) => entry.disposition === "hosted");
const validate = (manifest) => validateWave3Manifest(manifest, root);
const dispositions = (manifest) => manifest.exitChecklist.map((entry) => entry.disposition);
/** The validator refuses `manifest` after `change`, naming `message`. */
async function refuses(manifest, change, message) {
  const forged = structuredClone(manifest);
  change(forged);
  await expect(validate(forged)).rejects.toThrow(message);
}

it("passes local items from receipts, defers and reviews by the plan, and keeps hosted items pending", async () => {
  const manifest = await validate(await build());
  // Items 4, 6, 13, 16, 18 and 19 need real Cloudflare or a staging deploy; 1, 7 and
  // 17 need review; 14 and 15 left the wave. Item 16's local half also lacks native scenario parity.
  expect(dispositions(manifest)).toEqual([
    ...["review", "passed", "passed", "pending", "passed", "pending", "review", "passed", "passed"],
    ...["passed", "passed", "passed", "pending", "deferred", "deferred", "pending", "review"],
    ...["pending", "pending"],
  ]);
  expect(manifest.exitChecklist[18].pending.issues).toEqual([2]);
  expect(manifest.exitChecklist[3].pending).toEqual({
    missing:
      "real Cloudflare staging qualification: plan §18.2 and the hosted rows of the §17 matrix",
    issues: [],
  });
  expect(manifest.exitDecision.status).toBe("not-qualified");
  expect(manifest.cloudQualification.map((entry) => entry.disposition)).toEqual(
    Array(8).fill("pending"),
  );
  expect(manifest.scenarios.status).toBe("incomplete");
  expect(manifest.loadCurves.status).toBe("missing");

  expect(hostedFaults(manifest)).toEqual(
    hostedCases.map((entry) => ({ ...entry, status: "pending" })),
  );
  const forgeries = [
    [(m) => (hostedFaults(m)[0].status = "passed"), "fault matrix"],
    [(m) => Object.assign(m.exitChecklist[17], { disposition: "passed" }), "without hosted"],
    [(m) => (m.exitDecision.status = "pending-review"), "exit decision"],
    [(m) => (m.tests[2].commit = "0".repeat(40)), "receipt candidate mismatch"],
    [(m) => (m.tests[2].tree = "0".repeat(40)), "receipt tree mismatch"],
    [(m) => (m.scenarios.status = "passed"), "native scenario parity status"],
    [(m) => (m.scenarios.goldens = []), "committed goldens"],
    [(m) => Object.assign(m.cloudQualification[0], { disposition: "deferred" }), "§18.2"],
    [(m) => (m.cloudQualification[1].pending.issues = [3]), "§18.2"],
    [
      (m) => (m.faults.cases = m.faults.cases.filter((e) => e.disposition !== "hosted")),
      "fault matrix",
    ],
    [(m) => (m.faults.digest = digest("forged")), "fault matrix"],
  ];
  for (const [change, message] of forgeries) await refuses(manifest, change, message);
});

it("requires a SpaceDO colo independently of the configured placement hint", () => {
  const hint = { locationHint: "wnam" };
  expect(() => observedPlacement(hint)).toThrow("placement");
  expect(() => observedPlacement({ ...hint, colo: "hosted only" })).toThrow("placement");
  expect(observedPlacement({ ...hint, colo: "LHR" })).toBe("LHR");
});

it("accepts only complete unsampled fetch counters for the deployed Worker", () => {
  const row = {
    dimensions: { scriptVersion: "new", eventType: "fetch" },
    avg: { sampleInterval: 1 },
    max: { cpuTime: 1250, memoryUsageBytes: 65536, wallTime: 8125 },
    sum: { requests: 32, errors: 0, subrequests: 33 },
  };
  const read = (change, version = "new") =>
    platformMeasurement(
      {
        data: {
          viewer: {
            accounts: [
              {
                workersInvocationsAdaptive: [{ ...row, ...change }],
                durableObjectsInvocationsAdaptiveGroups: [],
              },
            ],
          },
        },
      },
      version,
      { fetch: 32 },
      1024,
    );
  expect(read({})).toEqual({
    cpuMs: 1.25,
    memoryBytes: 65536,
    wallMs: 8.125,
    subrequests: 33,
    bundleBytes: 1024,
  });
  expect(read({ sum: { ...row.sum, requests: 31 } })).toBeUndefined();
  expect(() => read({}, "old")).toThrow("unexpected Worker version");
  expect(() => read({ avg: { sampleInterval: 2 } })).toThrow("sampled");
  expect(() => read({ sum: { ...row.sum, errors: 1 } })).toThrow("failed");
  expect(() => read({ sum: { ...row.sum, requests: 33 } })).toThrow("traffic");
  expect(() => read({ max: { ...row.max, memoryUsageBytes: null } })).toThrow("counters");
});

it("requires the exact probe invocations even when unrelated traffic matches the count", () => {
  const url = "https://fixture.example/v1/runtime/qualification/wave3/load/catchUpStorm?probe=abc";
  const objectId = "a".repeat(64);
  const window = (durableObjectId, types, ...urls) => {
    const events = [
      ...urls.map((url) => ({ eventType: "fetch", event: { request: { method: "POST", url } } })),
      ...types.map((eventType) => ({ eventType, durableObjectId })),
    ].map((worker) => ({
      $metadata: { type: "cf-worker-event" },
      $workers: { scriptVersion: { id: "new" }, ...worker },
    }));
    return verifyProbeWindow(
      { success: true, result: { events: { events } } },
      "new",
      [url],
      objectId,
      "catchUpStorm",
    );
  };
  const verify = (...urls) => window(objectId, ["jsrpc", "alarm"], ...urls);
  const expected = verify(url);
  // A cron trigger inside the window is the Worker's own schedule, not probe traffic.
  expect(window(objectId, ["jsrpc", "alarm", "scheduled"], url)).toEqual(expected);
  expect(() => window(objectId, ["jsrpc", "alarm", "queue"], url)).toThrow("traffic");
  expect(() => verify()).toThrow("missing probe");
  expect(() => verify(url.replace("abc", "xyz"))).toThrow("traffic");
  expect(() => verify(url, url)).toThrow("traffic");
  expect(() => window(objectId, [], url)).toThrow("missing probe");
  expect(() => window(objectId, ["jsrpc"], url)).toThrow("missing probe");
  expect(() => window("c".repeat(64), ["jsrpc", "alarm"], url)).toThrow("traffic");

  // The Worker's own invocations, and the SpaceDO's in the Durable Object dataset.
  const read = (workerTypes, objectTypes) => {
    const workersInvocationsAdaptive = workerTypes.map((eventType) => ({
      dimensions: { scriptVersion: "new", eventType },
      avg: { sampleInterval: 1 },
      max: { cpuTime: 1000, memoryUsageBytes: 64, wallTime: 12345 },
      sum: { requests: 1, errors: 0, subrequests: 2 },
    }));
    const durableObjectsInvocationsAdaptiveGroups = objectTypes.map((type) => ({
      dimensions: { scriptVersion: "new", type },
      avg: { sampleInterval: 1 },
      max: { wallTime: 2000 },
      sum: { requests: 1, errors: 0 },
      quantiles: { cpuTimeP999: type === "alarm" ? 3300 : 1000 },
    }));
    return platformMeasurement(
      {
        data: {
          viewer: {
            accounts: [{ workersInvocationsAdaptive, durableObjectsInvocationsAdaptiveGroups }],
          },
        },
      },
      "new",
      expected,
      1024,
    );
  };
  expect(read(["fetch"], ["jsrpc"])).toBeUndefined();
  expect(read(["fetch"], ["jsrpc", "alarm"])).toEqual(read(["fetch", "cron"], ["jsrpc", "alarm"]));
  expect(() => read(["fetch", "queue"], ["jsrpc", "alarm"])).toThrow("traffic");
  // An RPC belongs to the Durable Object dataset, a fetch to the Worker's.
  expect(() => read(["fetch", "jsrpc"], ["jsrpc", "alarm"])).toThrow("traffic");
  expect(() => read(["fetch"], ["jsrpc", "alarm", "fetch"])).toThrow("traffic");
  expect(read(["fetch"], ["jsrpc", "alarm"])).toEqual({
    cpuMs: 3.3,
    memoryBytes: 64,
    wallMs: 12.345,
    subrequests: 2,
    bundleBytes: 1024,
  });
});

it("names the missing GraphQL permission without exposing the provider error", () => {
  expect(() =>
    platformMeasurement({ errors: [{ message: "not authorized" }] }, "new", 1, 1024),
  ).toThrow("Account Analytics Read");
});

function stagingFixture() {
  const command = "qualify:wave3:staging";
  const candidate = git("rev-parse", "HEAD");
  const deploy = { runId: "7", commit: candidate };
  const measurements = {
    hotSpace: { cpuMs: 1, memoryBytes: 2, subrequests: 3, wallMs: 4, bundleBytes: 5 },
    catchUpStorm: { cpuMs: 6, memoryBytes: 7, subrequests: 8, wallMs: 9, bundleBytes: 5 },
  };
  const artifact = async (result, override = {}) => {
    const dir = await mkdtemp(path.join(directory, "hosted-"));
    await mkdir(path.join(dir, "out"));
    await writeFile(path.join(dir, "out/wave3.json"), JSON.stringify(result));
    const record = hostedRecord({
      command,
      candidate,
      deploy,
      qualification: { runId: "8" },
      ...override,
    });
    return { dir, digest: await writeHostedEvidence(dir, record) };
  };
  const result = { items: checklist.hosted, measurements };
  return { artifact, result, measurements, command, deploy };
}

it("cites the final staging run for all eight items and both loads without replacing local evidence", async () => {
  const { artifact, result, measurements, command, deploy } = stagingFixture();
  const { dir, digest } = await artifact(result);
  const citation = { command, run: "8", digest };
  const manifest = await validateWave3Manifest(await build(dir), root, directory, dir);
  expect(manifest.cloudQualification).toEqual(
    checklist.hosted.map((item) => ({ item, disposition: "passed", citation, deploy })),
  );
  expect(hostedFaults(manifest)).toEqual(
    hostedCases.map((entry) => ({ ...entry, status: "passed", citation, deploy })),
  );
  const forged = structuredClone(manifest);
  hostedFaults(forged)[1].citation = { ...citation, run: "9" };
  await expect(validateWave3Manifest(forged, root, directory, dir)).rejects.toThrow("fault matrix");
  expect(manifest.loadCurves.hosted).toEqual({ measurements, citation, deploy });
  expect(manifest.loadCurves.status).toBe("missing");
  expect(manifest.exitChecklist[3].disposition).toBe("passed");
  expect(manifest.exitChecklist[17].pending).toEqual({
    missing:
      "a passing native scenario parity at the candidate; a passing load curves at the candidate",
    issues: [],
  });
  expect(manifest.exitChecklist[18].pending.issues).toEqual([2]);
  await expect(validate(manifest)).rejects.toThrow("hosted load measurements");
  manifest.loadCurves.hosted.measurements.hotSpace.cpuMs++;
  await expect(validateWave3Manifest(manifest, root, directory, dir)).rejects.toThrow(
    "hosted load measurements",
  );
  for (const [payload, override, reason] of [
    [result, { command: "qualify:wave3:start:staging" }, "another command"],
    [result, { failure: "failed" }, "did not pass"],
    [{ ...result, items: checklist.hosted.slice(1) }, {}, "every §18.2 item"],
    [{ ...result, measurements: { hotSpace: measurements.hotSpace } }, {}, "catchUpStorm cpuMs"],
  ]) {
    await expect(build((await artifact(payload, override)).dir)).rejects.toThrow(reason);
  }
});

it("keeps deployment parity pending even with passing local scenarios and all hosted items", async () => {
  const { artifact, result } = stagingFixture();
  const { dir } = await artifact(result);
  const command = RECEIPTS.find(([name]) => name === "test-long-run")[1];
  try {
    await writeReceipt("test-long-run", command, await nativeLog());
    const manifest = await validateWave3Manifest(await build(dir), root, directory, dir);
    const parity = manifest.exitChecklist[15];
    expect(parity.hosted.local).toBe("passed");
    expect(parity.disposition).toBe("pending");
    expect(parity.pending.missing).toBe(
      "hosted deployment semantic hashes matching headless execution",
    );
    parity.disposition = "passed";
    await expect(validateWave3Manifest(manifest, root, directory, dir)).rejects.toThrow(
      "without hosted evidence",
    );
  } finally {
    await writeReceipt("test-long-run", command);
  }
});

it("compares every native-owner run with its golden and records the load curves' unobserved budget as pending", async () => {
  const command = RECEIPTS.find(([name]) => name === "test-long-run")[1];
  const completeLog = await nativeLog();
  await writeReceipt("test-long-run", command, completeLog);
  const curves = path.join(directory, "load-curves");
  await mkdir(curves, { recursive: true });
  await writeReceipt(LOAD_CURVES[0], [...LOAD_CURVES[1], curves]);
  const candidate = { commit: git("rev-parse", "HEAD"), tree: git("rev-parse", "HEAD^{tree}") };
  const budget = { name: "EXAMPLE_BUDGET.unobserved", default: 1, status: "not-observable" };
  const data = {
    kind: "clockgrove.wave3-load-curves",
    candidate,
    status: "passed",
    budgets: [budget],
  };
  await writeFile(path.join(curves, "wave3-load-curves.json"), JSON.stringify(data));
  const manifest = await validate(await build());
  expect(manifest.scenarios.status).toBe("passed");
  await refuses(
    manifest,
    (m) => {
      m.scenarios.soak[0].boundary = "public-command";
    },
    "unexpected soak boundary",
  );
  const publicRow = (m) => m.scenarios.runs.find(({ run }) => run === foodPublic.run);
  const authored = manifest.scenarios.goldens.find(
    ({ run }) => run === foodPublic.run,
  ).finalStateHash;
  await refuses(
    manifest,
    (m) => {
      delete publicRow(m).boundary;
    },
    "match",
  );
  await refuses(
    manifest,
    (m) => {
      publicRow(m).finalStateHash = authored;
    },
    "match",
  );
  const rejectsParity = (change) =>
    refuses(manifest, (m) => change(m.scenarios), "native scenario parity status");
  for (const [group, id] of [
    ["soak", "fixture/long-run-30-days:aggregate"],
    ["runs", "fixture/rule-chain:uninterrupted"],
  ]) {
    await rejectsParity((scenarios) => {
      scenarios[group] = scenarios[group].filter(({ run }) => run !== id);
    });
    await rejectsParity((scenarios) => scenarios[group].push(scenarios[group][0]));
  }
  await rejectsParity(({ soak }) =>
    Object.assign(soak[0], { run: "fixture/long-run-30-days:unexpected" }),
  );
  await refuses(manifest, (m) => (m.scenarios.runs[0].finalStateHash = digest("x")), "match");
  expect(manifest.loadCurves.budgets[0].disposition).toEqual({ status: "pending", issues: [] });
  expect(manifest.exitChecklist[17].hosted.local).toBe("passed");
  expect(manifest.exitChecklist[17].disposition).toBe("pending");

  const aggregate = completeLog
    .split("\n")
    .find((line) => line.includes("fixture/long-run-30-days:aggregate:"));
  expect(aggregate).toBeDefined();
  await writeReceipt("test-long-run", command, completeLog.replace(`${aggregate}\n`, ""));
  expect((await validate(await build())).scenarios.status).toBe("incomplete");
  await writeReceipt("test-long-run", command, `${completeLog}${aggregate}\n`);
  await expect(build()).rejects.toThrow("reported twice");

  await writeReceipt("test-long-run", command, await nativeLog(() => digest("other")));
  await expect(build()).rejects.toThrow("golden mismatch");
});

it("refuses a receipt whose log digest or candidate does not match", async () => {
  const [name, command] = RECEIPTS.find(([entry]) => entry === "test-runtime");
  await writeReceipt(name, command);
  await writeFile(path.join(directory, `${name}.log`), "edited\n");
  await expect(build()).rejects.toThrow("receipt log mismatch");
  await writeReceipt(name, command, "ok\n", "0".repeat(40));
  await expect(build()).rejects.toThrow("candidate mismatch");
});

it("counts a busy place's catch-ups by the Workflows that ran, not by the alarms that asked", () => {
  const point = (name, label) => ({ name, label, value: 1, count: 1 });
  const { loadCurves } = loadCurvesResult({
    budgets: {
      activation: { maxCommands: 32, startWithinMs: 250 },
      dueWorkAdvance: { maxInputs: 32, maxEvents: 256 },
      spaceMailbox: { maxDepth: 32, requestDeadlineMs: 5_000, retryAfterSeconds: 1 },
    },
    hotSpace: [],
    catchUpStorm: [],
    overdueInline: [],
    busyPlace: [
      {
        elapsedMs: 1_000,
        waits: [1],
        // Two alarms registered one; one launch failed, and the other's Workflow ran two steps.
        points: [
          point("alarm_batch_ms", "catch-up"),
          point("alarm_batch_ms", "catch-up"),
          point("catch_up_starts", "workflow"),
          point("catch_up_step_ms", "continue"),
          point("catch_up_step_ms", "complete"),
        ],
      },
    ],
  });
  expect(loadCurves.busyPlace[0].catchUps).toEqual({ started: 1, steps: 2 });
});
