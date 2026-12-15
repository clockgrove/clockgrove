import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { governedLookup } from "./hosted-mcp.mjs";

let stage = "setup";
try {
  const {
    values: { out },
  } = parseArgs({ options: { out: { type: "string" } } });
  assert(out);
  const target = process.env.CLOCKGROVE_CLOUD_ENVIRONMENT;
  await governedLookup({
    stage: (value) => {
      stage = value;
    },
  });
  stage = "receipt";
  const boundary = target === undefined ? "hosted only" : "passed";
  const receipt = {
    environment: target ?? "local",
    global_fetch_strictly_public: boundary,
    noOwnZoneShortcuts: boundary,
    lookup: "passed",
    research: "passed",
  };
  await mkdir(out, { recursive: true });
  await writeFile(path.join(out, "wave5-mcp.json"), `${JSON.stringify(receipt)}\n`, { flag: "wx" });
  console.log(`Hosted MCP egress: ${boundary}`);
  if (target === undefined) process.exitCode = 1;
} catch {
  // Never print runtime payloads or connection details.
  console.error(`Wave 5 MCP qualification failed during ${stage}.`);
  process.exitCode = 1;
}
