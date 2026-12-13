#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const root = await realpath(process.cwd());
assert.equal(
  root,
  await realpath(
    execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim(),
  ),
  "Run from the world's Git root",
);
const file = path.join(root, "world-notes/requests.json");
const [command, id] = process.argv.slice(2);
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
  return `${match[1]}/${match[2]}`;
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
if (command === "read") {
  console.log(JSON.stringify(record, null, 2));
  process.exit(0);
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
  case "link":
    assert(request, "Unknown request");
    assert.equal(issue(payload.upstream), "clockgrove/clockgrove");
    assert.notEqual(issue(payload.worldIssue), "clockgrove/clockgrove");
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
      request.notified = true;
      result.notice = { id: request.id, capability: request.capability, url: request.upstream };
    }
    break;
  default:
    throw new Error("Use read, record <id>, link <id>, or observe <id>; mutations read JSON stdin");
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
