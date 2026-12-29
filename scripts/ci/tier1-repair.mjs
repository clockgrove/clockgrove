import { publicationBodies } from "./red-tier-report.mjs";
import { CLOCKGROVE_REPOSITORY } from "./world-release.mjs";

const line = (value) => String(value).replaceAll(/\s+/gu, " ").trim();
const repo = `https://github.com/${CLOCKGROVE_REPOSITORY}`;

function evidence(test, github) {
  const lines = [`- ${line(test.file)} — ${line(test.name ?? "module failure")}`];
  if (test.merge) {
    lines.push(`Merge ${test.merge}`);
    if (Number.isSafeInteger(test.pr)) {
      lines.push(`${repo}/pull/${test.pr}`);
      const issue =
        test.issue ??
        Number(github.context(test.pr)?.body?.match(/(?:closes|fixes|resolves)\s+#(\d+)/iu)?.[1]);
      if (Number.isSafeInteger(issue)) lines.push(`${repo}/issues/${issue}`);
    }
  }
  lines.push(line(test.detail));
  return lines.join("  ");
}

// A reopened alert needs a new Objective. The old one remains in its timeline.
export function ready(alert, github) {
  if (!alert) return false;
  let reopened;
  const candidates = new Set();
  for (const event of github.timeline(alert.number)) {
    if (event.event === "reopened") {
      candidates.clear();
      reopened = event.created_at;
    }
    const source = event.source?.issue;
    if (
      event.event === "cross-referenced" &&
      Number.isSafeInteger(source?.number) &&
      source.url === `https://api.github.com/repos/${CLOCKGROVE_REPOSITORY}/issues/${source.number}`
    )
      candidates.add(source.number);
  }
  for (const number of candidates) {
    const issue = github.read(number);
    if (
      issue.pull_request ||
      !issue.labels?.some((label) => label.name === "pendulum:objective") ||
      issue.state !== "closed" ||
      issue.state_reason !== "completed" ||
      (reopened && !(issue.created_at > reopened))
    )
      continue;
    const ids = issue.body?.match(/^<!-- pendulum:red-fix \{"alerts":\[([0-9,]+)\]\} -->/u)?.[1];
    if (ids?.split(",").includes(String(alert.number))) return true;
  }
  return false;
}

export function reconcile(run, github) {
  const alert = github.alert();
  const summary = `Tier 1 ${run.result} on ${run.sha} — ${run.url} (attempt ${run.attempt})`;
  const verified = alert && run.verification === alert.body && ready(alert, github);
  if (run.result === "success") {
    if (verified) {
      github.comment(alert.number, summary);
      github.update(alert.number, { state: "closed", state_reason: "completed" });
    }
    return;
  }

  // Pendulum copies the body at filing time, so include the diagnosis on creation.
  const report = [
    summary,
    "Other merges may continue. Read the linked requests to decide whether to update the test or repair the product.",
    "",
    ...run.tests.map((test) => evidence(test, github)),
  ];
  if (!run.tests.length) report.push("Tier 1 infrastructure failure. Check the run logs.");
  const [body, ...overflow] = publicationBodies(report.join("\n"));
  const number =
    alert?.number ??
    github.create({
      title: "Tier 1 tests failed on main",
      type: "Bug",
      labels: ["P0", "tier1-red"],
      body,
    });
  if (alert) {
    github.comment(number, alert.body);
    github.update(number, { body });
  }
  for (const part of overflow) github.comment(number, part);
  if (verified) {
    github.update(number, { state: "closed", state_reason: "not_planned" });
    github.update(number, { state: "open", state_reason: "reopened" });
  }
}
