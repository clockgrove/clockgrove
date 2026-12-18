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
