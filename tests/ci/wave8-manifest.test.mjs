import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import Ajv from "ajv";
import schema from "../../schemas/wave8-evidence-manifest.schema.json" with { type: "json" };
import { writeWave8Manifest } from "../../scripts/ci/wave8-manifest.mjs";
import declaration from "./wave8-entry.json" with { type: "json" };

test("Wave 8 binds the frozen fixture evidence and separates failed local and pending hosted lines", async (t) => {
  const out = await mkdtemp(path.join(tmpdir(), "wave8-"));
  t.after(() => rm(out, { recursive: true, force: true }));
  const root = path.resolve(import.meta.dirname, "../..");
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const commands = Object.fromEntries(
    [
      "test:scenarios",
      "test:lifecycle",
      "test:social",
      "test:ecology",
      "test:summaries",
      "test:e2e:north-star",
      "test:soak",
      "test:a11y",
      "eval:product",
      "conformance",
    ].map((key) => [key, { command: ["pnpm", key], status: "failed" }]),
  );
  await writeWave8Manifest({ out, commit, declaration, commands });
  const record = JSON.parse(await readFile(path.join(out, "wave8-manifest.json"), "utf8"));
  assert.equal(record.exitDecision, "not-qualified");
  assert.equal(record.candidate.commit, commit);
  const scenario = record.scenarios[0];
  assert.deepEqual(scenario.seeds, [
    { name: "weather", seed: "grove-weather-seed" },
    { name: "lifecycle", seed: "grove-lifecycle-seed" },
  ]);
  assert.equal(
    scenario.goldenHash,
    createHash("sha256")
      .update(
        await readFile(
          path.join(root, "worlds/fixture/reference/goldens/favorite-snack-house.json"),
        ),
      )
      .digest("hex"),
  );
  assert.deepEqual(
    record.checklist
      .filter((row) => row.issue === 951 && row.status === "pending")
      .map((row) => row.line),
    [
      "Production-demo route",
      "Live observation feed and MCP lookup",
      "All ten deployed paths",
      "Worker/DO deploy",
      "Main deployment and clean setup",
      "qualify:wave8:staging",
    ],
  );
  assert.equal(record.textParity.status, "failed");
  const validate = new Ajv().compile(schema);
  assert.equal(validate({ ...record, exitDecision: "qualified-locally" }), false);
  commands["test:e2e:north-star"].status = "passed";
  await assert.rejects(
    writeWave8Manifest({ out, commit, declaration, commands }),
    /scripted\.json/,
  );
});
