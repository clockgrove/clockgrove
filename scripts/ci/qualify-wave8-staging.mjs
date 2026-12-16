import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { wave8Continuity } from "./wave8-continuity.mjs";
import { wave8Demo } from "./wave8-demo.mjs";
import { wave8Mcp } from "./wave8-mcp.mjs";
import { wave8Observation } from "./wave8-observation.mjs";
import { wave8Products } from "./wave8-products.mjs";

try {
  const {
    values: { out },
  } = parseArgs({ options: { out: { type: "string" } } });
  assert(out);
  await mkdir(out, { recursive: true });
  const write = (file, record) =>
    writeFile(path.join(out, file), `${JSON.stringify(record)}\n`, { flag: "wx" });

  const resume = await wave8Continuity("resume");
  const { candidate, deploy, status } = resume;
  assert.equal(status, deploy === null ? "hosted only" : "passed");
  const items = {};
  const probes = {
    scenarios: wave8Products,
    demo: wave8Demo,
    observation: wave8Observation,
    mcp: wave8Mcp,
  };
  let version;
  for (const [name, probe] of Object.entries(probes)) {
    const result = await probe({ candidate, deploy });
    assert.equal(result.name, name);
    assert.equal(result.status, status);
    assert.equal(result.candidate, candidate);
    assert.deepEqual(result.deploy, deploy);
    if (name === "scenarios") version = result.version;
    if (name === "demo" && deploy) assert.equal(result.version, version);
    const evidence = `${name}.json`;
    await write(evidence, result);
    items[name] = { status, evidence, ...(name === "scenarios" && { ids: result.ids }) };
  }
  await write("wave8.json", { ...resume, items });
  console.log(`Wave 8 finish: ${status}`);
  if (status !== "passed") process.exitCode = 1;
} catch {
  console.error("Wave 8 finish failed");
  process.exitCode = 1;
}
