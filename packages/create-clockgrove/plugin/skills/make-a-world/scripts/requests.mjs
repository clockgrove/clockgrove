#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

// Keep publication identity bound to this world even when launched by another Git process.
const localVariables = new Set([
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_OBJECT_DIRECTORY",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE",
  "GIT_PREFIX",
  "GIT_SHALLOW_FILE",
  "GIT_COMMON_DIR",
]);
const gitEnvironment = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) =>
      !localVariables.has(key) &&
      !/^GIT_CONFIG_(KEY|VALUE)_/u.test(key) &&
      !/^GIT_TRACE/u.test(key) &&
      key !== "GIT_CURL_VERBOSE",
  ),
);

const root = await realpath(process.cwd());
assert.equal(
  root,
  await realpath(
    execFileSync("git", ["rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      env: gitEnvironment,
    }).trim(),
  ),
  "Run from the world's Git root",
);
const file = path.join(root, "world-notes/requests.json");
const [command, id] = process.argv.slice(2);
/** @typedef {{ id: string, notified: boolean, worldIssue: string | null, upstream: string | null, capability?: string }} WorldRequest */
/** @type {{ format: string, requests: WorldRequest[] }} */
let record = { format: "world-requests/1", requests: [] };
try {
  record = JSON.parse(await readFile(file, "utf8"));
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
assert.equal(record.format, "world-requests/1", "Unknown request record");
assert(Array.isArray(record.requests), "Invalid requests");
const nonempty = (value) => typeof value === "string" && value.trim().length > 0;
const issue = (url) => {
  assert(nonempty(url), "Expected issue URL");
  const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/([1-9]\d*)$/u.exec(url);
  assert(match, "Expected canonical GitHub issue URL");
  return `${match[1]}/${match[2]}`.toLowerCase();
};
const publication = async () => {
  const metadata = execFileSync("git", ["rev-parse", "--absolute-git-dir"], {
    encoding: "utf8",
    env: gitEnvironment,
  }).trim();
  const { destination } = JSON.parse(
    await readFile(path.join(metadata, "clockgrove-publish.json"), "utf8"),
  );
  assert(Number.isSafeInteger(destination?.id) && destination.id > 0, "Publish the world first");
  assert(nonempty(destination.fullName), "Missing verified publication destination");
  execFileSync(
    "git",
    ["rev-parse", "--verify", `refs/clockgrove-published/${destination.id}^{commit}`],
    {
      stdio: "pipe",
      env: gitEnvironment,
    },
  );
  return destination.fullName.toLowerCase();
};
const validateWorld = async (url) => {
  assert.equal(
    issue(url),
    await publication(),
    "World issue must belong to the published repository",
  );
  assert.notEqual(issue(url), "clockgrove/clockgrove", "World must have its own repository");
};
const ids = new Set();
for (const request of record.requests) {
  assert(nonempty(request.id) && !ids.has(request.id), "Invalid request identity");
  ids.add(request.id);
  for (const field of ["capability", "note", "alternative", "source"])
    assert(nonempty(request[field]), `Invalid ${field}`);
  assert.equal(typeof request.notified, "boolean");
  assert((request.worldIssue === null) === (request.upstream === null), "Incomplete issue links");
  if (request.upstream !== null) {
    assert.equal(issue(request.upstream), "clockgrove/clockgrove");
    assert.notEqual(issue(request.worldIssue), "clockgrove/clockgrove");
  }
}
async function execute() {
  if (command === "read") {
    console.log(JSON.stringify(record, null, 2));
    return;
  }
  let input = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) input += chunk;
  const payload = JSON.parse(input);
  let result;
  const request = record.requests.find((item) => item.id === id);
  switch (command) {
    case "record": {
      assert(nonempty(id), "Supply a stable ask id");
      for (const field of ["capability", "note", "alternative", "source"])
        assert(nonempty(payload[field]), `Supply ${field}`);
      const next = {
        id,
        ...Object.fromEntries(
          ["capability", "note", "alternative", "source"].map((field) => [field, payload[field]]),
        ),
        worldIssue: null,
        upstream: null,
        notified: false,
      };
      if (request) {
        for (const field of ["capability", "note", "alternative", "source"])
          assert.equal(request[field], next[field], "Ask id already records a different request");
      } else record.requests.push(next);
      result = request ?? next;
      break;
    }
    case "prepare-link": {
      await validateWorld(payload.issue?.html_url);
      assert.equal(issue(payload.upstream), "clockgrove/clockgrove");
      assert.equal(typeof payload.issue.body, "string", "Read the world's note issue body");
      const original = payload.issue.body;
      const marker = /\n<!-- clockgrove-feedback:v1:[a-f0-9]{64} -->\s*$/u.exec(original);
      const insertion = `\n\nCapability request: ${payload.upstream}\n`;
      const body = marker
        ? original.slice(0, marker.index) + insertion + original.slice(marker.index)
        : original + insertion;
      // GitHub's issue body limit is also used by publish.mjs feedbackBody.
      result =
        body.length <= 65_536
          ? { method: "body", body }
          : { method: "comment", body: insertion.trim() };
      break;
    }
    case "link":
      assert(request, "Unknown request");
      assert.equal(issue(payload.upstream), "clockgrove/clockgrove");
      await validateWorld(payload.worldIssue);
      assert.equal(typeof payload.receipt?.body, "string", "Read back the world issue or comment");
      assert(
        payload.receipt.html_url === payload.worldIssue ||
          (payload.receipt.html_url.startsWith(`${payload.worldIssue}#issuecomment-`) &&
            /^#issuecomment-[1-9]\d*$/u.test(
              payload.receipt.html_url.slice(payload.worldIssue.length),
            )),
        "Receipt must be the world issue or its comment",
      );
      assert(
        payload.receipt.body.split(/\r?\n/u).includes(`Capability request: ${payload.upstream}`),
        "World issue receipt must contain the upstream link",
      );
      assert(
        request.upstream === null ||
          (request.upstream === payload.upstream && request.worldIssue === payload.worldIssue),
        "Request already linked; do not replace its receipts",
      );
      request.upstream = payload.upstream;
      request.worldIssue = payload.worldIssue;
      result = request;
      break;
    case "observe":
      assert(request?.upstream, "Link the published request first");
      assert.equal(payload.html_url, request.upstream, "Observed another issue");
      assert(["open", "closed"].includes(payload.state), "Invalid issue state");
      result = { notice: null };
      if (payload.state === "closed" && payload.state_reason === "completed" && !request.notified) {
        const upstream = request.upstream;
        const alreadyNotified = record.requests.some(
          (item) => item.notified && item.upstream?.toLowerCase() === upstream.toLowerCase(),
        );
        request.notified = true;
        if (!alreadyNotified)
          result.notice = { id: request.id, capability: request.capability, url: request.upstream };
      }
      break;
    default:
      throw new Error(
        "Use read, record <id>, prepare-link, link <id>, or observe <id>; mutations read JSON stdin",
      );
  }
  if (command === "prepare-link") {
    console.log(JSON.stringify(result));
    return;
  }
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = await mkdtemp(path.join(path.dirname(file), ".requests-"));
  try {
    const next = path.join(temporary, "record.json");
    await writeFile(next, `${JSON.stringify(record, null, 2)}\n`);
    await rename(next, file);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  console.log(JSON.stringify(result));
}
await execute();
