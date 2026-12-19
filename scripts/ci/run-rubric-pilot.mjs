// Wave 5 rubric pilot (#1552). Dispatch qualify:wave5:pilot:staging as in the development runbook.
// For a direct run, pass --out <new directory> and three --judge IDs, with
// CLOCKGROVE_STAGING_OWNER_TOKEN, VERCEL_AI_GATEWAY_API_KEY and CLOCKGROVE_STAGING_DEPLOY set.
//
// This spends Gateway credits, runs three Talk scripts with beacon.pilot that can change staging,
// and sends blinded dialogue and selected evidence to judges. Keep records and scores private
// until manifest digests are checked, then delete the directory, including partial runs.
//
// Each judge must rate the named dimension at 1 or 2 for at least three of four seeded flaws.
// Unweighted Cohen’s kappa covers the first two judges’ 24 paired ratings including two clean
// controls (null if undefined). It is descriptive. Average scores within one point and use the
// median of three for larger differences. Offline tests replay staging and Gateway replies.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createPilotJudge } from "./judge-rubric-pilot.mjs";
import { checkScriptedConversations, pilotEvidence } from "./rubric-pilot-evidence.mjs";
import { runParticipant } from "./scripted-rubric-pilot.mjs";
import { stagingOwner } from "./staging-runtime.mjs";

// The last judge resolves disputed items.
const stagingJudges = ["openai/gpt-4.1", "google/gemini-3-flash", "anthropic/claude-sonnet-4.6"];

class PilotCredentialError extends Error {}

async function stagingCredential() {
  try {
    const { token } = await stagingOwner();
    if (token?.trim()) return token;
  } catch {
    // The issuer's diagnostics can include secret material.
  }
  throw new PilotCredentialError("Missing staging owner token. Check TRUSTED_ISSUER_KEYS.");
}

export async function runRubricPilot(args, env, transport = fetch) {
  const { values } = parseArgs({
    args,
    options: {
      staging: { type: "boolean" },
      out: { type: "string" },
      judge: { type: "string", multiple: true },
    },
  });
  assert(values.out && !(values.staging && values.judge));
  const apiKey = env.VERCEL_AI_GATEWAY_API_KEY;
  if (!apiKey?.trim()) throw new PilotCredentialError("Missing VERCEL_AI_GATEWAY_API_KEY");
  const credential = values.staging
    ? stagingCredential
    : async () => env.CLOCKGROVE_STAGING_OWNER_TOKEN;
  // Check access before spending on calibration. The hosted token lasts only a minute,
  // so mint again for each Talk and export request.
  if (!(await credential())?.trim())
    throw new PilotCredentialError("Missing CLOCKGROVE_STAGING_OWNER_TOKEN");
  const deploy = JSON.parse(env.CLOCKGROVE_STAGING_DEPLOY);
  const out = values.staging ? join(values.out, "pilot") : values.out;
  await mkdir(out, { mode: 0o700 });
  const judge = await createPilotJudge({
    models: values.staging ? stagingJudges : values.judge,
    apiKey,
    transport,
  });
  const records = await runParticipant({ credential, deploy, out, transport });
  checkScriptedConversations(records);
  const files = [];
  for (const [index, record] of records.entries()) {
    const scores = await judge(record);
    const file = join(out, `scored-${index + 1}.json`);
    await writeFile(file, `${JSON.stringify({ ...record, scores })}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    files.push(file);
  }
  const summary = { candidate: deploy.commit, evidence: await pilotEvidence(deploy.commit, files) };
  if (values.staging) {
    await writeFile(join(out, "summary.json"), `${JSON.stringify(summary)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
  }
  return summary;
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await runRubricPilot(process.argv.slice(2), process.env)));
  } catch (error) {
    // Assertion errors and provider diagnostics can contain private dialogue.
    console.error(
      error instanceof PilotCredentialError
        ? error.message
        : "Pilot failed. Check credentials, deployment, output directory and judge calibration.",
    );
    process.exitCode = 1;
  }
}
