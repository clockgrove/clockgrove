// Every infra CLI prints through one masked exit point (scripts/check-secrets.mjs, maskedOutput):
// each command here is run as the owner or the deploy job runs it, with a secret-shaped value
// planted where its failure reports, and that value never reaches stdout, stderr or the step
// summary.
import { execFileSync, spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { root } from "../../scripts/ci/evidence.mjs";
import { stateKeys } from "../../scripts/ci/state-store.mjs";

const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
// The credential-shaped value of tests/infra/world-scope.journey.test.mjs, built at run time.
const pasted = ["sk", "proj", "abcdefghijklmnopqrstuvwx"].join("-");
const fixture = path.join(root, "worlds/fixture");
let temporary;
let summary;
beforeAll(async () => {
  temporary = await mkdtemp(path.join(os.tmpdir(), "clockgrove-cli-output-"));
  summary = path.join(temporary, "summary.md");
});
afterAll(() => rm(temporary, { recursive: true, force: true }));

// A world repository outside the checkout holding the fixture world's staging inputs, `change`
// applied to its environment and Wrangler file.
async function world(name, change) {
  const dir = path.join(temporary, name);
  await cp(path.join(fixture, "deploy"), path.join(dir, "deploy"), {
    recursive: true,
    filter: (source) => !/development/u.test(path.basename(source)),
  });
  await writeFile(
    path.join(dir, "manifest.json"),
    JSON.stringify({ id: "clockgrove.test-world", version: "1.0.0" }),
  );
  await writeFile(path.join(dir, "CLOCKGROVE_COMMIT"), `${head}\n`);
  const files = ["deploy/environments/staging.json", "deploy/wrangler/staging.json"];
  const [config, wrangler] = await Promise.all(
    files.map(async (file) => JSON.parse(await readFile(path.join(dir, file), "utf8"))),
  );
  // Outside the checkout the file names no `main`; the deploy sets it to Clockgrove's entry.
  delete wrangler.main;
  change(config, wrangler);
  await writeFile(path.join(dir, files[0]), JSON.stringify(config));
  await writeFile(path.join(dir, files[1]), JSON.stringify(wrangler));
  return dir;
}

// Runs one CLI in its own process. `fetch` (a CLI_FETCH_STUB value: `{refuse}` or `{json}`) stands in
// for the network through tests/infra/fixtures/fetch-stub.mjs, so a provider's failure or response
// carries the planted value.
function cli(script, args, { env = {}, fetch } = {}) {
  const stub = fetch ? ["--import", path.join(root, "tests/infra/fixtures/fetch-stub.mjs")] : [];
  const stubEnv = fetch ? { CLI_FETCH_STUB: JSON.stringify(fetch) } : {};
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...stub, path.join(root, script), ...args], {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        GITHUB_STEP_SUMMARY: summary,
        ...stubEnv,
        ...env,
      },
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output }));
  });
}

async function expectWithheld(run, prefix) {
  const { code, output } = await run;
  const written = await readFile(summary, "utf8").catch(() => "");
  expect(code).toBe(1);
  expect(output).toContain(prefix);
  expect(output).toContain("***");
  expect(output).not.toContain(pasted);
  expect(written).not.toContain(pasted);
}

const placeholders = Object.fromEntries(
  [
    "CLOUDFLARE_API_TOKEN",
    "NEON_API_KEY",
    "INFRA_STATE_ACCESS_KEY_ID",
    "INFRA_STATE_SECRET_ACCESS_KEY",
    "GITHUB_TOKEN",
  ].map((name) => [name, "placeholder"]),
);
const hosted = {
  ...placeholders,
  INFRA_STATE_BUCKET: "shared-state",
  GITHUB_REPOSITORY: "owner/clockgrove",
};
// The request's URL and the provider's reason, as a proxy or client library reports a failure.
const refused = (reason) => ({ refuse: reason });

it("world:deploy: a secret-shaped key pasted into a world file is masked in the schema refusal", async () => {
  const dir = await world("pasted-key", (config) => {
    config[pasted] = 1;
  });
  await expectWithheld(
    cli("scripts/world-deploy.mjs", ["--world", dir, "--environment", "staging", "--plan"]),
    "world:deploy: ",
  );
});

it("infra:plan: a state bucket failure naming a secret-shaped value is masked", async () => {
  await expectWithheld(
    cli("scripts/infra-plan.mjs", ["staging", "--world", fixture], {
      env: hosted,
      fetch: refused(`proxy refused ${pasted}`),
    }),
    "infra:plan staging: ",
  );
});

it("infra:state: a failed read of a secret-shaped backup key is masked", async () => {
  const key = `${stateKeys("clockgrove-test-world", "staging").backups}${pasted}.tfstate`;
  await expectWithheld(
    cli("scripts/infra-state.mjs", ["restore", "staging", key, "--world", fixture], {
      env: hosted,
      fetch: refused("socket hang up"),
    }),
    "infra:state: ",
  );
});

it("infra:retire: a release run id from GitHub's response is masked in the refusal", async () => {
  await expectWithheld(
    cli("scripts/infra-retire.mjs", ["staging", head, "--world", fixture], {
      env: hosted,
      fetch: { json: { workflow_runs: [{ id: pasted, status: "queued" }] } },
    }),
    "infra:retire: a Guarded release run may deploy",
  );
});

it("deploy: an evidence manifest field named by a secret-shaped value is masked", async () => {
  const evidence = path.join(temporary, "evidence");
  await mkdir(evidence);
  await writeFile(path.join(evidence, "evidence-manifest.json"), JSON.stringify({ [pasted]: 1 }));
  await expectWithheld(
    cli("scripts/ci/deploy.mjs", [], {
      env: {
        DEPLOY_ENVIRONMENT: "staging",
        DEPLOY_WORLD: fixture,
        DEPLOY_CANDIDATE: head,
        CI_EVIDENCE_DIR: evidence,
      },
    }),
    "deployment held or failed: incomplete evidence manifest",
  );
});

it("infra:validate: a secret-shaped value in a failed assertion's diff is masked", async () => {
  const dir = await world("pasted-origin", (_config, wrangler) => {
    wrangler.vars.RUNTIME_ORIGIN = `https://${pasted}.example.org`;
  });
  await expectWithheld(
    cli("scripts/infra-validate.mjs", ["--world", dir]),
    "AssertionError [ERR_ASSERTION]",
  );
});

it("test:cloud: a secret-shaped world path in the suite's load failure is masked", async () => {
  // A world repository outside the checkout with no CLOCKGROVE_COMMIT: the suite's world reader
  // refuses it at load, naming its directory.
  const dir = path.join(temporary, pasted);
  await mkdir(dir);
  await writeFile(
    path.join(dir, "manifest.json"),
    JSON.stringify({ id: "clockgrove.test-world", version: "1.0.0" }),
  );
  await expectWithheld(
    cli("scripts/test-cloud.mjs", [
      "ci",
      "--world",
      dir,
      "--",
      "tests/cloud/environment.journey.test.mjs",
    ]),
    "no CLOCKGROVE_COMMIT pin",
  );
}, 60_000);
