// Read one local test:runtime run. Write its parent JSON reporter to <dir>/parent.json and
// point CLOCKGROVE_WAVE4_CHILD_RESULTS at the same fresh directory for the native reports.
// node scripts/ci/wave6-inspector-privacy.mjs <dir> emits only public case names and outcomes.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { digest } from "./evidence.mjs";

const decision = "apps/runtime/test/decision-cognition.journey.postgres.test.ts";
const household = "apps/runtime/test/actor-household.postgres.test.ts";
const launchers = {
  [decision]: "follows a keeper's decision back to the world events behind the beliefs it read",
  [household]: "owns the household and ranking fixture",
};
const audit =
  "withholds and audits belief and policy reads without the required authority and excludes inaccessible episodes from later decisions";
const edges = "ranks visible feelings and pages household facts without granting access";
const inspectors = [
  {
    subject: "decision-cognition",
    route: "/v1/runtime/decision-cognition",
    file: decision,
    allowed:
      "walks the post-contradiction decision back through the contradicted revision 2 to revision 1",
    privateView: "attributed revisions and sources",
    publicView: "withheld",
    audit,
  },
  {
    subject: "policy-chain",
    route: "/v1/runtime/decision-cognition",
    file: decision,
    allowed:
      "follows a policy action through its adopted skill to the keeper's perceived source events",
    privateView: "adopted skill, binding, action and cited revisions",
    publicView: "withheld",
    audit,
  },
  {
    subject: "actor-household",
    route: "/v1/runtime/actors/household",
    file: household,
    allowed: edges,
    privateView: "objective and subjective edges",
    publicView: "objective edges only",
    audit: edges,
  },
];

async function readReport(directory, file) {
  const bytes = await readFile(path.join(directory, file));
  return { digest: digest(bytes), value: JSON.parse(bytes) };
}

function suite(report, file) {
  const matched = report.testResults.filter(
    (item) => item.name === file || item.name.endsWith(`/${file}`),
  );
  if (matched.length !== 1) throw new Error("expected one matching suite");
  return matched[0];
}

function outcome(file, name) {
  const matches = file.assertionResults.filter((item) => item.fullName === name);
  if (matches.length !== 1) return "incomplete";
  const status = matches[0].status;
  return status === "passed" || status === "failed" ? status : "incomplete";
}

async function nativeEvidence(directory, files, parent, file, launcher) {
  const matches = files.filter(
    (name) => name.startsWith(`${file.replaceAll("/", "-")}-`) && name.endsWith(".results.json"),
  );
  if (matches.length !== 1) return { status: "incomplete", reason: "expected one native report" };
  try {
    const child = await readReport(directory, matches[0]);
    const outer = suite(parent, file);
    const inner = suite(child.value, file);
    const times = [outer.startTime, inner.startTime, inner.endTime, outer.endTime];
    if (!times.every(Number.isFinite) || times.some((time, i) => i > 0 && time < times[i - 1]))
      return { status: "incomplete", reason: "native suite outside parent run" };
    const status =
      outer.status === "failed" || inner.status === "failed" || child.value.success !== true
        ? "failed"
        : outcome(outer, launcher);
    return { status, inner, nativeDigest: child.digest };
  } catch {
    return { status: "incomplete", reason: "unreadable or unmatched suite" };
  }
}

async function matrix(directory) {
  const parent = await readReport(directory, "parent.json");
  const files = await readdir(directory);
  const sources = {};
  const rows = [];
  for (const [file, launcher] of Object.entries(launchers)) {
    const { inner, ...source } = await nativeEvidence(
      directory,
      files,
      parent.value,
      file,
      launcher,
    );
    sources[file] = { launcher, ...source };
    for (const { subject, route, allowed, audit, privateView, publicView } of inspectors.filter(
      (item) => item.file === file,
    )) {
      const cases = [...new Set([allowed, audit])].map((name) => ({
        name,
        status: inner ? outcome(inner, name) : "incomplete",
      }));
      const statuses = [source.status, ...cases.map((item) => item.status)];
      let status = "passed";
      if (statuses.includes("failed")) status = "failed";
      else if (statuses.includes("incomplete")) status = "incomplete";
      rows.push({
        subject,
        route,
        scope: "live",
        file,
        status,
        cases,
        expectations: [
          {
            authority: "runtime:world-inspect with private_cognition",
            http: 200,
            view: privateView,
            audit: "allow:served",
          },
          {
            authority: "runtime:world-inspect without private_cognition",
            http: 200,
            view: publicView,
            audit: "allow:withheld",
          },
          {
            authority: "without runtime:world-inspect",
            http: 403,
            view: "authorization_refused",
            audit: "deny:runtime-grant-missing",
          },
        ],
      });
    }
  }
  return {
    formatVersion: 1,
    suite: "wave6-inspector-privacy",
    passed: parent.value.success === true && rows.every((row) => row.status === "passed"),
    parentDigest: parent.digest,
    sources,
    rows,
  };
}

try {
  if (process.argv.length !== 3) throw new Error("expected one report directory");
  const report = await matrix(process.argv[2]);
  console.log(JSON.stringify(report, null, 2));
  if (!report.passed) process.exitCode = 1;
} catch {
  // Raw Vitest diagnostics can name private fixture records. Keep the public report bounded.
  console.log(
    JSON.stringify({
      formatVersion: 1,
      suite: "wave6-inspector-privacy",
      passed: false,
      status: "incomplete",
      reason: "missing, malformed, duplicate or unmatched native evidence",
    }),
  );
  process.exitCode = 1;
}
