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
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { Octokit } from "@octokit/rest";
import { createPilotJudge } from "./judge-rubric-pilot.mjs";
import { checkScriptedConversations, pilotEvidence } from "./rubric-pilot-evidence.mjs";
import { runParticipant } from "./scripted-rubric-pilot.mjs";
import { stagingOwner } from "./staging-runtime.mjs";

// The last judge resolves disputed items.
const stagingJudges = ["openai/gpt-4.1", "google/gemini-3-flash", "anthropic/claude-sonnet-4.6"];

// Scored records hold private dialogue, so a hosted run stores them only in this private repository.
const EVIDENCE = { owner: "clockgrove", repo: "internal" };
const quiet = { debug() {}, info() {}, warn() {}, error() {} };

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
  if (values.staging && !env.PILOT_EVIDENCE_TOKEN?.trim())
    throw new PilotCredentialError("Missing PILOT_EVIDENCE_TOKEN");
  const destination = values.staging ? join(values.out, "pilot") : values.out;
  await mkdir(destination, { mode: 0o700 });
  if (!values.staging)
    return (
      await score({ out: destination, models: values.judge, apiKey, transport, credential, deploy })
    ).summary;

  // The hosted job retains its entire output even on failure or timeout, so scored records stay
  // in a scratch directory and go only to the private evidence repository.
  const out = await mkdtemp(join(tmpdir(), "rubric-"));
  try {
    const github = new Octokit({
      auth: env.PILOT_EVIDENCE_TOKEN,
      request: { fetch: transport },
      log: quiet,
    });
    try {
      await github.rest.repos.get(EVIDENCE);
    } catch {
      throw new PilotCredentialError(
        "Check PILOT_EVIDENCE_TOKEN: it needs Contents read and write on clockgrove/internal",
      );
    }
    const { summary, files } = await score({
      out,
      models: stagingJudges,
      apiKey,
      transport,
      credential,
      deploy,
    });
    const folder = `evidence/rubric-pilot/${deploy.commit}/run-${env.GITHUB_RUN_ID ?? "local"}-${env.GITHUB_RUN_ATTEMPT ?? "1"}`;
    for (const file of files)
      await github.rest.repos.createOrUpdateFileContents({
        ...EVIDENCE,
        path: `${folder}/${basename(file)}`,
        message: `Rubric pilot evidence for ${deploy.commit.slice(0, 12)}`,
        content: (await readFile(file)).toString("base64"),
      });
    const stored = { ...summary, stored: `${EVIDENCE.owner}/${EVIDENCE.repo}/${folder}` };
    await writeFile(join(destination, "summary.json"), `${JSON.stringify(stored)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    return stored;
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}

async function score({ out, models, apiKey, transport, credential, deploy }) {
  const judge = await createPilotJudge({
    models,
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
  return { summary, files };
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
