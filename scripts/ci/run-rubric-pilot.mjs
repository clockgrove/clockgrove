// Wave 5 rubric pilot (#1552). From the deployed checkout, set CLOCKGROVE_STAGING_OWNER_TOKEN,
// VERCEL_AI_GATEWAY_API_KEY and CLOCKGROVE_STAGING_DEPLOY (receipt JSON with commit, decimal
// string runId and UTC completedAt). Set PILOT to a new directory outside the checkout.
// Set FIRST, SECOND and THIRD to available Gateway model IDs, one each from openai/gpt-,
// google/gemini- and anthropic/claude-. The last judge resolves disputed items.
//
//   node scripts/ci/run-rubric-pilot.mjs --out "$PILOT" --judge "$FIRST" --judge "$SECOND" --judge "$THIRD"
//   pnpm run qualify:wave5 --pilot-evidence "$PILOT/scored-1.json" --pilot-evidence "$PILOT/scored-2.json" --pilot-evidence "$PILOT/scored-3.json"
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

export async function runRubricPilot(args, env, transport = fetch) {
  const { values } = parseArgs({
    args,
    options: { out: { type: "string" }, judge: { type: "string", multiple: true } },
  });
  const token = env.CLOCKGROVE_STAGING_OWNER_TOKEN;
  const deploy = JSON.parse(env.CLOCKGROVE_STAGING_DEPLOY);
  const out = values.out;
  assert(token?.trim() && out);
  await mkdir(out, { mode: 0o700 });
  const judge = await createPilotJudge({
    models: values.judge,
    apiKey: env.VERCEL_AI_GATEWAY_API_KEY,
    transport,
  });
  const records = await runParticipant({ token, deploy, out, transport });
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
  return { candidate: deploy.commit, evidence: await pilotEvidence(deploy.commit, files) };
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await runRubricPilot(process.argv.slice(2), process.env)));
  } catch {
    // Assertion errors and provider diagnostics can contain private dialogue.
    console.error(
      "Pilot failed. Check credentials, deployment, output directory and judge calibration.",
    );
    process.exitCode = 1;
  }
}
