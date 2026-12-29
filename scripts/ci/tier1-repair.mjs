import { createHash } from "node:crypto";
import { publicationBodies } from "./red-tier-report.mjs";
import { CLOCKGROVE_REPOSITORY } from "./world-release.mjs";

const line = (value) => String(value).replaceAll(/\s+/gu, " ").trim();
const words = (value) =>
  new Set(
    line(value)
      .toLowerCase()
      .match(/[a-z]{4,}/gu)
      ?.filter(
        (word) =>
          ![
            "that",
            "this",
            "with",
            "from",
            "when",
            "test",
            "tests",
            "they",
            "have",
            "their",
            "then",
            "should",
            "does",
          ].includes(word),
      ),
  );

function guidance(test, read) {
  if (!test.merge) return "Investigate as a likely fault.";
  const evidence = words([test.claim ?? "", test.name ?? ""].join(" "));
  let best,
    score = 0;
  for (const number of new Set([test.issue, test.pr])) {
    if (!Number.isSafeInteger(number) || number < 1) continue;
    // Prefer the requesting issue over the PR proof table.
    if (score >= 2) break;
    const body = read(number)?.body ?? "";
    const acceptance = body
      .split(/^##+\s+(?:Acceptance(?: criteria)?|What must be true)\s*$/imu)[1]
      ?.split(/^##+ /mu)[0];
    if (!acceptance) continue;
    for (const entry of acceptance.trim().split(/\n(?=\s*(?:\d+[.)]|[-*] |\|\s*\d+\s*\|))/u)) {
      const shared = [...words(entry)].filter((word) => evidence.has(word)).length;
      if (shared > score) {
        score = shared;
        best = `#${number} — ${line(entry)}`;
      }
    }
  }
  // A single common term is weak evidence. Leave the decision to the fixer.
  return score >= 2
    ? `Likely intentional behaviour change. Check acceptance ${best}`
    : `Likely fault. ${best ? "Possible acceptance " + best : "No matching acceptance entry found."}`;
}

function groups(tests, read) {
  const causes = new Map();
  for (const test of tests) {
    const key =
      test.merge ??
      createHash("sha256")
        .update(JSON.stringify([test.file, test.name]))
        .digest("hex");
    const lines = causes.get(key) ?? [];
    const merge = test.merge ? `Merge ${test.pr ? "#" + test.pr + " " : ""}${test.merge}. ` : "";
    lines.push(
      `- ${line(test.file)} — ${line(test.name ?? "module failure")}\n  ${merge}${line(test.detail)}\n  ${guidance(test, read)}`,
    );
    causes.set(key, lines);
  }
  return causes;
}

function repairs(alert) {
  const rows = alert?.body?.matchAll(/^- #([0-9]+) cause ([a-f0-9]+)$/gmu) ?? [];
  return new Map(Array.from(rows, ([, number, key]) => [key, Number(number)]));
}

const completed = (issue) => issue.state === "closed" && issue.state_reason === "completed";

// Pendulum groups alerts in the first line of its fix Objective. A cross-reference
// alone can also be a comment about a later alert, which still needs its own fix.
function covered(number, github) {
  const bug = github.read(number);
  if (bug.state === "closed") return completed(bug);
  for (const event of github.timeline(number)) {
    const source = event.source?.issue;
    if (
      event.event !== "cross-referenced" ||
      !Number.isSafeInteger(source?.number) ||
      source.url !== `https://api.github.com/repos/${CLOCKGROVE_REPOSITORY}/issues/${source.number}`
    )
      continue;
    const issue = github.read(source.number);
    if (
      issue.pull_request ||
      !issue.labels?.some((label) => label.name === "pendulum:objective") ||
      !completed(issue)
    )
      continue;
    const ids = issue.body?.match(/^<!-- pendulum:red-fix \{"alerts":\[([0-9,]+)\]\} -->/u)?.[1];
    if (ids?.split(",").includes(String(number))) return true;
  }
  return false;
}

export function ready(alert, github) {
  const ids = [...repairs(alert).values()];
  return ids.length > 0 && ids.every((number) => covered(number, github));
}

function publish(issue, text, github) {
  for (const body of publicationBodies(text)) github.comment(issue, body);
}

// Only a verification of this exact set of completed repairs can close it.
// Keep the small active set in the issue body, with run evidence in comments.
export function reconcile(run, github) {
  const alert = github.alert();
  const summary = `Tier 1 ${run.result} on ${run.sha} — ${run.url} (attempt ${run.attempt})`;
  const active = repairs(alert);
  const verifiedSet = alert && run.verification === alert.body && ready(alert, github);
  if (verifiedSet) {
    for (const id of active.values()) {
      github.update(id, { state: "closed", state_reason: "completed" });
    }
    active.clear();
  }
  if (run.result === "success") {
    if (verifiedSet) {
      publish(alert.number, summary, github);
      github.update(alert.number, { state: "closed", state_reason: "completed" });
    }
    return;
  }
  const title = "Tier 1 tests failed on main";
  const number =
    alert?.number ??
    github.create({ title, type: "Bug", labels: ["P0", "tier1-red"], body: summary });
  publish(number, summary, github);
  for (const [key, id] of active) if (github.read(id).state === "closed") active.delete(key);
  const tests = run.tests.length
    ? run.tests
    : [{ file: "Tier 1 infrastructure", detail: "No failed test recorded. Check the run logs." }];
  for (const [key, lines] of groups(tests, github.context)) {
    const body = lines.join("\n");
    let id = active.get(key);
    if (!id) {
      const parts = publicationBodies(
        `## Goal\nRepair this cause of tier 1 alert #${number}. Other causes have independent repairs.\n\n## Acceptance\n1. The listed failures pass on main. Preserve intended behaviour and update outdated claims.\n\n## Evidence\n${summary}\n${body}`,
      );
      id = github.create({
        type: "Bug",
        labels: ["P0", "tier1-repair"],
        title: `Repair tier 1 failure ${key.slice(0, 12)} for alert #${number}`,
        body: parts.shift(),
      });
      for (const part of parts) github.comment(id, part);
      active.set(key, id);
    } else publish(id, summary + "\n" + body, github);
    publish(number, `Repair #${id}\n${body}`, github);
  }
  github.update(number, {
    body: [
      summary,
      "Other merges may continue.",
      "",
      "## Repairs",
      ...[...active].map(([key, id]) => `- #${id} cause ${key}`),
    ].join("\n"),
  });
}
