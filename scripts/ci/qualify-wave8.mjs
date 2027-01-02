import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import Ajv from "ajv";
import schema from "../../schemas/wave8-entry.schema.json" with { type: "json" };
import declaration from "../../tests/ci/wave8-entry.json" with { type: "json" };
import { ownedSubprocess, withSubprocessDeadline } from "../lib/subprocess.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
// Qualification allows 120 minutes for commands and 90 for soak. Reserve another 30 for local gates.
const timeoutMs = 240 * 60_000;

export function wave8Commands(out) {
  const validate = new Ajv({ strict: false }).compile(schema);
  assert.ok(validate(declaration), JSON.stringify(validate.errors));
  const scripts = [
    "test:scenarios",
    "test:lifecycle",
    "test:social",
    "test:ecology",
    "test:summaries",
    "test:conversations",
    "test:e2e:north-star",
    "test:soak",
    "test:a11y",
    "eval:product",
  ];
  const commands = Object.fromEntries(scripts.map((name) => [name, ["pnpm", name]]));
  commands["test:soak"].push(path.join(out, "soak"));
  commands.conformance = [
    "pnpm",
    "exec",
    "vitest",
    "run",
    "--root",
    "packages/simulator",
    "--config",
    "vitest.config.ts",
    "test/conformance/conformance.test.ts",
  ];
  return commands;
}

export async function runProof(command, env) {
  const [executable, ...args] = command;
  const result = await ownedSubprocess(executable, args, {
    cwd: root,
    env,
    timeoutMs,
    inherit: true,
  });
  const passed = result.status === 0 && !result.error && !result.timedOut && !result.signal;
  return { command, status: passed ? "passed" : "failed" };
}

async function run() {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((arg) => arg !== "--"),
    options: {
      out: { type: "string" },
      "hosted-start-evidence": { type: "string" },
      "hosted-evidence": { type: "string" },
    },
  });
  const commit = git("rev-parse", "HEAD");
  assert.equal(
    git("status", "--porcelain"),
    "",
    "commit the frozen source candidate before qualification",
  );
  const out =
    values.out === undefined
      ? await mkdtemp(path.join(tmpdir(), "clockgrove-wave8-"))
      : path.resolve(values.out);
  if (values.out !== undefined) {
    await mkdir(path.dirname(out), { recursive: true });
    await mkdir(out, { mode: 0o700 });
  }
  console.log("Wave 8 evidence", out);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !/API_KEY|CLOCKGROVE_MODEL_LIVE|WAKE_TRIAGE_CONFIG|MODERATION_SHADOW_CONFIG|CLOCKGROVE_CONFORMANCE_WORLDS|CLOCKGROVE_TEST_TIER|NORTH_STAR_TRACE_DIR/u.test(
          key,
        ),
    ),
  );
  const commands = {};
  for (const [name, command] of Object.entries(wave8Commands(out))) {
    console.log(command.join(" "));
    commands[name] = await runProof(
      command,
      name === "test:e2e:north-star"
        ? { ...env, NORTH_STAR_TRACE_DIR: path.join(out, "traces") }
        : env,
    );
  }
  const { writeWave8Manifest } = await import("./wave8-manifest.mjs");
  assert.equal(git("rev-parse", "HEAD"), commit, "candidate changed during qualification");
  assert.equal(git("status", "--porcelain"), "", "source changed during qualification");
  const manifest = await writeWave8Manifest({
    commit,
    out,
    declaration,
    commands,
    hostedStartEvidence: values["hosted-start-evidence"],
    hostedEvidence: values["hosted-evidence"],
  });
  console.log("Wave 8", manifest.exitDecision, path.join(out, "wave8-manifest.json"));
  if (
    manifest.exitDecision !== "qualified-locally" ||
    Object.values(commands).some((proof) => proof.status !== "passed")
  )
    process.exitCode = 1;
}

if (import.meta.main) await withSubprocessDeadline(run, timeoutMs);
