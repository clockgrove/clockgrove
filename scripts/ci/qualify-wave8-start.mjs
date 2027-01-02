import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { wave8Continuity } from "./wave8-continuity.mjs";

try {
  const {
    values: { out },
  } = parseArgs({ options: { out: { type: "string" } } });
  assert(out);
  await mkdir(out, { recursive: true });
  const result = await wave8Continuity("start");
  await writeFile(path.join(out, "wave8.json"), `${JSON.stringify(result)}\n`, { flag: "wx" });
  console.log(`Wave 8 start: ${result.status}`);
  if (result.status !== "passed") process.exitCode = 1;
} catch (error) {
  // Only the first line of a probe's own assertion message is printed, never the compared values;
  // anything else is named by its class.
  const detail =
    error instanceof assert.AssertionError && !error.generatedMessage
      ? error.message.split("\n")[0]
      : error instanceof Error
        ? error.name
        : "unknown";
  console.error(`Wave 8 start failed: ${detail}`);
  process.exitCode = 1;
}
