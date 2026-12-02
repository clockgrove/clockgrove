// CI guards nothing else exercises: the contract checker refuses drift, evidence never promotes an
// unobserved or failed command to a pass, test:runtime and browser journey shards run each file
// once and count only as a complete set, Quality measures a pull request against the main it merges
// into, and deadlines settle termination-resistant descendants; the license check reads SPDX expressions, npm's legacy
// licenses array and exact-version verified records.
import { execFileSync, spawnSync } from "node:child_process";
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";
import { browserShardCommands, browserShards } from "../../scripts/ci/browser-shards.mjs";
import {
  collectEvidence,
  commandLimitsMs,
  fileInventory,
  readPassingReceipt,
  recordCommand,
  validateEvidence,
} from "../../scripts/ci/evidence.mjs";
import {
  installedNativeTools,
  validateNativeRecoveryProof,
} from "../../scripts/ci/native-recovery.mjs";
import {
  CALIBRATION_REFERENCE_MS,
  fixtureEnvironment,
  fixtureWallTimeBound,
  hostWallTimeBound,
} from "../../scripts/ci/qualify-wave3-load-curves.mjs";
import {
  assertRuntimePartition,
  partitionRuntimeFiles,
  runtimeShards,
  shardCommands,
} from "../../scripts/ci/runtime-shards.mjs";
import { checkContractDrift, generateContractInventory } from "../../scripts/contract-drift.mjs";
import { journeyPaths, journeyReasons } from "../../scripts/journey-scope.mjs";
import { checkLicense, componentLicenses, openAdvisories } from "../../scripts/supply-chain.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const run = (command, args, cwd = root) =>
  spawnSync(command, args, { cwd, encoding: "utf8", timeout: 90_000 });
const execution = { provider: "local", runId: null, runAttempt: null };
async function inTemporary(prefix, operation) {
  const directory = await mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await operation(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
// Spawns scripts/contract-drift.mjs twice and reprints every contract source.
it(
  "contract checker ignores reformatting, rejects unregenerated drift and derives a new version",
  () =>
    inTemporary("clockgrove-contract-journey-", async (directory) => {
      await cp(
        path.join(root, "packages/contracts/src"),
        path.join(directory, "packages/contracts/src"),
        { recursive: true },
      );
      await cp(
        path.join(root, "scripts/contracts.generated.json"),
        path.join(directory, "scripts/contracts.generated.json"),
      );
      const baseline = await checkContractDrift(directory);
      const sources = path.join(directory, "packages/contracts/src");
      // The contract sources the checker reads (scripts/contract-drift.mjs `inventory`): `.ts` files, contract directories included.
      for (const name of await readdir(sources, { recursive: true })) {
        if (!name.endsWith(".ts")) continue;
        const text = await readFile(path.join(sources, name), "utf8");
        const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
        await writeFile(
          path.join(sources, name),
          ts.createPrinter({ removeComments: true }).printFile(file),
        );
      }
      expect(await checkContractDrift(directory)).toEqual(baseline);
      await writeFile(
        path.join(directory, "packages/contracts/src/drift.ts"),
        "export interface ChangedSchema { readonly newField: string }\n",
      );
      const drift = run("node", [path.join(root, "scripts/contract-drift.mjs"), directory]);
      expect(drift.status).not.toBe(0);
      expect(`${drift.stdout}${drift.stderr}`).toContain("contract drift: regenerate");
      expect(
        run("node", [path.join(root, "scripts/contract-drift.mjs"), directory, "--generate"])
          .status,
      ).toBe(0);
      expect((await checkContractDrift(directory)).version).not.toBe(baseline.version);
    }),
  60_000,
);
// Two pull requests from one base change neighbouring contracts; Quality's candidate for each is its
// merge onto the base it lands on, so this replays PR CI and both merge-queue orders.
it(
  "contract-changing pull requests from one base pass PR CI and the merge queue in either order",
  () =>
    inTemporary("clockgrove-contract-race-", async (directory) => {
      const git = (...args) => {
        const result = run(
          "git",
          ["-c", "user.name=ci", "-c", "user.email=ci@invalid", ...args],
          directory,
        );
        expect(result.status, result.stderr).toBe(0);
      };
      const sources = path.join(directory, "packages/contracts/src");
      await cp(path.join(root, "packages/contracts/src"), sources, { recursive: true });
      await cp(
        path.join(root, "scripts/contracts.generated.json"),
        path.join(directory, "scripts/contracts.generated.json"),
      );
      git("init", "-b", "main");
      git("add", ".");
      git("commit", "-m", "base");
      const versions = new Set([(await checkContractDrift(directory)).version]);
      for (const [branch, file] of [
        ["a", "channels.ts"],
        ["b", "cognition.ts"],
      ]) {
        git("switch", "-c", branch, "main");
        await writeFile(path.join(sources, file), `export type Race${branch} = "${branch}";\n`, {
          flag: "a",
        });
        await generateContractInventory(directory);
        git("commit", "-am", branch);
      }
      for (const order of [["a"], ["b"], ["a", "b"], ["b", "a"]]) {
        git("switch", "--detach", "main");
        for (const branch of order) {
          git("merge", "--no-ff", "-m", `queue ${branch}`, branch);
          versions.add((await checkContractDrift(directory)).version);
        }
      }
      // Base, a, b, and a+b reached in either order: every change is a new version.
      expect(versions.size).toBe(4);
    }),
  60_000,
);
it(
  "evidence binds receipts to the observed command and never promotes an unobserved outcome",
  () =>
    inTemporary("clockgrove-evidence-journey-", async (directory) => {
      expect(await recordCommand(directory, "node-version", ["node", "--version"])).toBe(0);
      const manifest = await collectEvidence(directory, execution);
      const observed = await readPassingReceipt(directory, "node-version", manifest.candidate, [
        "node",
        "--version",
      ]);
      for (const mutation of [
        { tree: "0".repeat(40) },
        { exitCode: 23 },
        { signal: "SIGTERM" },
        { command: ["node", "--help"] },
      ]) {
        await writeFile(
          path.join(directory, "node-version.result.json"),
          JSON.stringify({ ...observed, ...mutation }),
        );
        await expect(
          readPassingReceipt(directory, "node-version", manifest.candidate, ["node", "--version"]),
        ).rejects.toThrow();
      }
      await writeFile(path.join(directory, "node-version.result.json"), JSON.stringify(observed));
      expect(
        await recordCommand(directory, "signal", [
          "node",
          "-e",
          'process.kill(process.pid, "SIGTERM")',
        ]),
      ).not.toBe(0);
      const killed = JSON.parse(await readFile(path.join(directory, "signal.result.json"), "utf8"));
      expect(killed).toMatchObject({ exitCode: null, status: "unknown", signal: "SIGTERM" });
      const collected = await collectEvidence(directory, execution);
      await expect(
        validateEvidence({ ...collected, commands: [{ ...killed, status: "passed" }] }),
      ).rejects.toThrow("execution outcome mismatch");
      await expect(
        validateEvidence({ ...manifest, knownRisks: ["ghp_" + "z".repeat(36)] }),
      ).rejects.toThrow("secret-shaped value detected");
      // Deployment retry evidence is held to what the deploy produces (tests/infra covers each rule).
      const publication = (status, attempt) => ({
        ...observed,
        command: ["Wrangler Worker publication"],
        status,
        exitCode: status === "passed" ? 0 : 1,
        ...(attempt ? { attempt } : {}),
      });
      await expect(
        validateEvidence({
          ...manifest,
          deployments: [
            {
              environment: "staging",
              commit: manifest.candidate.commit,
              buildDigest: `sha256:${"1".repeat(64)}`,
              status: "passed",
              phases: [publication("unknown"), publication("passed", 2)],
            },
          ],
        }),
      ).rejects.toThrow("deploy retry of a phase that is never retried");
      // A phase stopped at its time limit is unknown and ends the deploy (tests/infra as above).
      const timedOut = {
        ...observed,
        command: ["OpenTofu provision apply"],
        status: "unknown",
        exitCode: null,
        signal: "SIGKILL",
        errorCode: "ETIMEDOUT",
        reason: "timeout",
      };
      const buildDigest = `sha256:${"1".repeat(64)}`;
      const stopped = (phases) => ({
        ...manifest,
        candidate: { ...manifest.candidate, buildDigest },
        artifacts: manifest.artifacts.map((artifact) => ({ ...artifact, buildDigest })),
        deployments: [
          {
            environment: "staging",
            commit: manifest.candidate.commit,
            buildDigest,
            status: "unknown",
            phases,
          },
        ],
      });
      await expect(validateEvidence(stopped([timedOut]))).resolves.toBeDefined();
      // Failed migrations may have applied some files: their effect is unknown, never a clean failure.
      const migrations = { ...publication("unknown"), command: ["database migrations"] };
      await expect(validateEvidence(stopped([migrations]))).resolves.toBeDefined();
      await expect(
        validateEvidence(stopped([{ ...migrations, status: "failed" }])),
      ).rejects.toThrow("execution outcome mismatch");
      await expect(
        validateEvidence(
          stopped([timedOut, { ...publication("passed"), command: ["Hyperdrive identity"] }]),
        ),
      ).rejects.toThrow("deployment continued after a time-limited phase");
      // A call refused for the deploy's time budget never ran: failed with no observation.
      const refused = {
        ...timedOut,
        status: "failed",
        signal: null,
        errorCode: null,
        reason: "budget",
        completedAt: timedOut.startedAt,
      };
      await expect(
        validateEvidence({
          ...stopped([refused]),
          deployments: [{ ...stopped([refused]).deployments[0], status: "failed" }],
        }),
      ).resolves.toBeDefined();
      await expect(recordCommand(directory, "node-version", ["node", "--version"])).rejects.toThrow(
        "refuse overwriting prior command evidence",
      );
    }),
  60_000,
);
// Spawns `vitest list` once for the bare run and once per shard, serially (scripts/ci/runtime-shards.mjs):
// about 3 s idle; on a loaded Quality runner it timed out at 31 s (run 41385415754), so its budget grows with the shard count.
it(
  "test:runtime shards run every bare-run file exactly once and count only as a complete set",
  () =>
    inTemporary("clockgrove-runtime-shards-", async (directory) => {
      expect(partitionRuntimeFiles(["a", "b", "c", "d"], { a: 5, b: 4, c: 3 }, 2)).toEqual([
        ["a", "c"],
        ["b", "d"],
      ]);
      const runtime = await runtimeShards();
      const { files, shards } = runtime;
      expect(files).toContain("apps/runtime/test/native.postgres.test.ts");
      expect(files).not.toContain("apps/runtime/test/runtime.postgres.test.ts");
      const [first, ...rest] = shards;
      expect(() => assertRuntimePartition(files, [first.slice(1), ...rest])).toThrow();
      expect(() => assertRuntimePartition(files, [...shards, []])).toThrow("names a file");
      const alsoDatabase = (names) =>
        names ? [...names, "apps/runtime/test/runtime.postgres.test.ts"].sort() : files;
      await expect(runtimeShards(4, alsoDatabase)).rejects.toThrow("runs exactly its files");
      expect(shardCommands(runtime)[0][1].slice(0, 4)).toEqual([
        "pnpm",
        "run",
        "test:runtime",
        "--no-file-parallelism",
      ]);
      const missing = async () => (await collectEvidence(directory, execution)).extensions;
      for (const [index, [label, command]] of shardCommands(runtime).entries()) {
        if (index > 0) expect((await missing()).missingCommands).toContain("test:runtime");
        await recordCommand(directory, label, ["node", "--version"]);
        const file = path.join(directory, `${label}.result.json`);
        await writeFile(
          file,
          JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), command }),
        );
      }
      const manifest = await collectEvidence(directory, execution);
      expect(manifest.extensions.missingCommands).not.toContain("test:runtime");
      expect(manifest.extensions.runtimeShards).toEqual(runtime);
      const doubled = { files, shards: [[...first, rest[0][0]], ...rest] };
      await expect(
        validateEvidence({
          ...manifest,
          extensions: { ...manifest.extensions, runtimeShards: doubled },
        }),
      ).rejects.toThrow("exactly one shard");
    }),
  120_000,
);
// Spawns `vitest list` once for the config and once per shard (scripts/ci/browser-shards.mjs); no browser launches.
it(
  "browser shards run every journey exactly once and count as passed only as a complete set",
  () =>
    inTemporary("clockgrove-browser-shards-", async (directory) => {
      const browser = await browserShards();
      const { files, shards } = browser;
      expect(files).toContain("tests/ci/renderer-content.journey.browser.test.mjs");
      const extra = (names) => (names ? [...names, files.find((f) => !names.includes(f))] : files);
      await expect(browserShards(4, extra)).rejects.toThrow("runs exactly its files");
      const record = async (label, command, overrides = {}) => {
        await recordCommand(directory, label, ["node", "--version"]);
        const file = path.join(directory, `${label}.result.json`);
        const receipt = { ...JSON.parse(await readFile(file, "utf8")), command, ...overrides };
        await writeFile(file, JSON.stringify(receipt));
      };
      const commands = browserShardCommands(browser);
      for (const [index, [label, command]] of commands.entries()) {
        if (index > 0)
          expect((await collectEvidence(directory, execution)).browser.status).not.toBe("passed");
        await record(label, command);
      }
      const manifest = await collectEvidence(directory, execution);
      expect(manifest.browser).toEqual({
        status: "passed",
        evidence: commands.map(([label]) => `${label}.result.json`),
      });
      expect(manifest.extensions.browserShards).toEqual(browser);
      const doubled = { files, shards: [[...shards[0], shards[1][0]], ...shards.slice(1)] };
      await expect(
        validateEvidence({
          ...manifest,
          extensions: { ...manifest.extensions, browserShards: doubled },
        }),
      ).rejects.toThrow("exactly one shard");
      await rm(path.join(directory, `${commands[3][0]}.result.json`));
      await record(commands[3][0], commands[3][1], { exitCode: 1, status: "failed" });
      expect((await collectEvidence(directory, execution)).browser.status).toBe("failed");
    }),
  180_000,
);
it("Quality measures a pull request against the main its merge commit was built on, not the event's base.sha", () =>
  inTemporary("clockgrove-contract-base-", async (directory) => {
    const quality = await readFile(path.join(root, ".github/workflows/quality.yml"), "utf8");
    expect(quality).not.toContain("pull_request.base.sha");
    const scripts = [
      ...quality.matchAll(
        /Record the contract base commit\n.*\n +PUSH_BEFORE: \$\{\{ github\.event\.before \}\}\n.*run: \|\n((?: {10}.*\n)+)/gu,
      ),
    ].map(([, script]) => script);
    expect(scripts).toHaveLength(2);
    const git = (...args) =>
      run("git", ["-c", "user.name=ci", "-c", "user.email=ci@invalid", ...args], directory).stdout;
    git("init", "-b", "main");
    git("commit", "--allow-empty", "-m", "stale base");
    git("switch", "-c", "pr");
    git("commit", "--allow-empty", "-m", "pull request");
    git("switch", "main");
    git("commit", "--allow-empty", "-m", "main moved");
    const main = git("rev-parse", "HEAD").trim();
    git("merge", "--no-ff", "pr", "-m", "merge ref");
    const GITHUB_ENV = path.join(directory, "env");
    for (const script of scripts) {
      for (const GITHUB_EVENT_NAME of ["pull_request", "push"]) {
        const env = { ...process.env, GITHUB_EVENT_NAME, GITHUB_ENV, PUSH_BEFORE: "before" };
        expect(spawnSync("bash", ["-ec", script], { cwd: directory, env }).status).toBe(0);
      }
    }
    expect(await readFile(GITHUB_ENV, "utf8")).toBe(
      `CONTRACT_BASE_COMMIT=${main}\nCONTRACT_BASE_COMMIT=before\n`.repeat(2),
    );
  }));
// #381: the browser journeys outgrew 30 minutes; their limit and kill grace stay inside Quality's job.
it("the browser journey's command limit exceeds the default and fits Quality's job", async () => {
  const workflow = await readFile(path.join(root, ".github/workflows/quality.yml"), "utf8");
  const jobMinutes = Number(/timeout-minutes: (\d+)/u.exec(workflow)[1]);
  expect(commandLimitsMs.browser).toBeGreaterThan(30 * 60_000);
  expect(commandLimitsMs.browser + 30_000 + 2 * 60_000).toBeLessThan(jobMinutes * 60_000);
});
it("CI deadlines settle termination-resistant descendants without promoting timeout to pass", () =>
  inTemporary("clockgrove-deadline-", async (directory) => {
    const descendant = `const net = require('node:net'); process.on('SIGTERM', () => {}); const server = net.createServer(); server.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ pid: process.pid, port: server.address().port })));`;
    const leader = `const { spawn } = require('node:child_process'); process.on('SIGTERM', () => process.exit(0)); spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], { stdio: ['ignore', 'inherit', 'inherit'] }); setInterval(() => {}, 1000);`;
    expect(
      await recordCommand(directory, "stalled", [process.execPath, "-e", leader], {
        timeoutMs: 500,
        killGraceMs: 100,
      }),
    ).not.toBe(0);
    const receipt = JSON.parse(await readFile(path.join(directory, "stalled.result.json"), "utf8"));
    expect(receipt).toMatchObject({ status: "unknown", errorCode: "ETIMEDOUT" });
    const observed = JSON.parse(
      (await readFile(path.join(directory, "stalled.log"), "utf8")).trim(),
    );
    const stat = await readFile(`/proc/${observed.pid}/stat`, "utf8").catch((error) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    expect(stat === "" || stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z ")).toBe(true);
    const { createConnection } = await import("node:net");
    const { once } = await import("node:events");
    const socket = createConnection({ host: "127.0.0.1", port: observed.port });
    socket.setTimeout(1_000, () => socket.destroy(new Error("owned descendant remains active")));
    try {
      expect((await once(socket, "error"))[0].code).toBe("ECONNREFUSED");
    } finally {
      socket.destroy();
    }
  }));
it("license check evaluates SPDX OR, AND, precedence and WITH, and refuses garbled expressions", () => {
  const verdict = (license) => {
    try {
      checkLicense(license, "component");
      return "allowed";
    } catch {
      return "refused";
    }
  };
  expect(
    [
      "(AFL-2.1 OR BSD-3-Clause)",
      "MIT AND AFL-2.1",
      "AFL-2.1 OR MIT AND GPL-2.0",
      "(AFL-2.1 OR MIT) AND ISC",
      "GPL-2.0 WITH Classpath-exception-2.0 OR MIT",
      "MIT WITH LLVM-exception",
      "(MIT OR ISC",
      "MIT or ISC",
      "MIT ISC",
      "SEE LICENSE IN LICENSE.md",
    ].map(verdict),
  ).toEqual([
    "allowed",
    "refused",
    "refused",
    "allowed",
    "allowed",
    "refused",
    "refused",
    "refused",
    "refused",
    "refused",
  ]);
});
it("vulnerability scan accepts an advisory only for its exact version, GHSA id and until date", () => {
  const advisory = { url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc", severity: "high" };
  const accepted = new Map([
    ["pkg@1.2.3 GHSA-aaaa-bbbb-cccc", { until: "2026-12-17", reason: "x", evidence: "y" }],
  ]);
  const open = (versions, list = [advisory], today = "2026-12-17") =>
    Object.keys(openAdvisories({ pkg: list }, { pkg: versions }, { accepted, today }));
  expect([
    open(["1.2.3"]),
    open(["1.2.3"], [advisory], "2026-12-18"),
    open(["1.2.4"]),
    open(["1.2.3", "1.2.4"]),
    open(["1.2.3"], [{ ...advisory, url: "https://github.com/advisories/GHSA-dddd-eeee-ffff" }]),
    open([]),
  ]).toEqual([[], ["pkg"], ["pkg"], ["pkg"], ["pkg"], ["pkg"]]);
  expect(Object.keys(openAdvisories({}, {}, { accepted, today: "2026-12-17" }))).toEqual([]);
});
// #367: a legacy list names every licence the package is under, so each must be allowed.
it("license check reads npm's legacy licenses array and verified records for the exact version only", () => {
  const verdict = (key, metadata) => {
    try {
      checkLicense(componentLicenses(key, metadata)[0]?.expression, key);
      return "allowed";
    } catch (error) {
      return error.message.endsWith("missing dependency license") ? "missing" : "refused";
    }
  };
  const legacy = (...types) => ({ licenses: types.map((type) => ({ type, url: "x" })) });
  expect([
    verdict("format@0.2.2", legacy("MIT")),
    verdict("dual@1.0.0", legacy("GPL-2.0", "MIT")),
    verdict("both@1.0.0", legacy("MIT", "GPL-3.0")),
    verdict("permissive@1.0.0", legacy("MIT", "Apache-2.0")),
    verdict("gpl@1.0.0", legacy("GPL-2.0")),
    verdict("empty@1.0.0", { licenses: [] }),
    verdict("prose@1.0.0", legacy("Apache 2.0")),
    verdict("operator@1.0.0", legacy("MIT", "OR")),
    verdict("untyped@1.0.0", { licenses: [{ url: "x" }] }),
    verdict("object@1.0.0", { licenses: { type: "MIT" } }),
    verdict("@google/design.md@0.4.0", {}),
    verdict("@google/design.md@0.4.1", {}),
    verdict("@google/design.md@0.4.0", { license: "GPL-2.0" }),
  ]).toEqual([
    "allowed",
    "refused",
    "refused",
    "allowed",
    "refused",
    "missing",
    "missing",
    "missing",
    "missing",
    "missing",
    "allowed",
    "missing",
    "refused",
  ]);
});

// #367: a fixture password or synthetic token in a failing run's output once withheld the whole log.
// The log is kept; only the job's own secret values and high-signal material are masked.
it(
  "CI evidence keeps a command log and masks only secret values",
  () =>
    inTemporary("clockgrove-evidence-mask-", async (directory) => {
      const secret = `job-${"s".repeat(24)}`;
      const fixture = `${["pass", "word"].join("")}: "fixture-pass"`;
      const token = `ghp_${"z".repeat(36)}`;
      process.env.CLOCKGROVE_TEST_API_TOKEN = secret;
      try {
        const printed = [fixture, `token ${secret}`, token, "expected 2, got 3"].join("\n");
        expect(
          await recordCommand(directory, "masked", [
            "node",
            "-e",
            `console.log(${JSON.stringify(printed)}); process.exit(1)`,
          ]),
        ).toBe(1);
        expect(await readFile(path.join(directory, "masked.log"), "utf8")).toBe(
          `${fixture}\ntoken ***\n***\nexpected 2, got 3\n`,
        );
        expect((await fileInventory(directory)).map((file) => file.path)).toEqual([
          "masked.log",
          "masked.result.json",
        ]);
      } finally {
        delete process.env.CLOCKGROVE_TEST_API_TOKEN;
      }
    }),
  30_000,
);

// #367: the browser journey ran only for apps/ changes, and a fixed load-curve bound failed a
// slower runner that finished every point.
it("journey scope follows what the journey tests and apps load; the load-curve bound scales with the host", () => {
  const scope = journeyReasons(
    [
      "packages/contracts/src/scene.ts",
      "apps/web/src/x.ts",
      // Loaded by the journey tests, not by an app: the migrations and database helpers the native
      // harness applies, and the dev-world launcher the journey spawns. Since #578 no journey loads
      // the asset package.
      "packages/assets/src/cli.ts",
      "db/migrations/0999_x.sql",
      "scripts/database/lib.mjs",
      "scripts/dev-world.mjs",
      "docs/x.md",
      "scripts/ci/evidence.mjs",
      "tests/ci/regressions.test.mjs",
    ],
    journeyPaths(root),
  );
  expect(scope.map((reason) => reason.file)).toEqual([
    "packages/contracts/src/scene.ts",
    "apps/web/src/x.ts",
    "db/migrations/0999_x.sql",
    "scripts/database/lib.mjs",
    "scripts/dev-world.mjs",
  ]);
  expect(
    [CALIBRATION_REFERENCE_MS / 2, CALIBRATION_REFERENCE_MS * 2].map(hostWallTimeBound),
  ).toEqual([600_000, 1_200_000]);
  // The bound reaches the fixture's native owner: a host twice as slow runs it under 1,200 s, not
  // the fixed 600 s that stopped it before; run on its own, the fixture keeps the base.
  const slow = hostWallTimeBound(CALIBRATION_REFERENCE_MS * 2);
  expect(fixtureWallTimeBound(fixtureEnvironment("/results", slow, {}))).toBe(1_200_000);
  expect(fixtureWallTimeBound({})).toBe(600_000);
});

// #381: a dependency update left the recovery check expecting the previous Wrangler, Miniflare and
// workerd. The expectation is what the lockfile installs, and the workerd binary's own report.
it("native recovery expects the runtime tools the lockfile installs, not an earlier pin", async () => {
  const lock = await readFile(path.join(root, "pnpm-lock.yaml"), "utf8");
  const locked = (name) => new RegExp(`^  ${name}@([^:(>]+)[:(]`, "mu").exec(lock)?.[1];
  const pins = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  const workerd = locked("workerd");
  const binary = `node_modules/.pnpm/workerd@${workerd}/node_modules/workerd/bin/workerd`;
  const installed = {
    node: pins.engines.node,
    pnpm: pins.packageManager.slice("pnpm@".length),
    wrangler: locked("wrangler"),
    miniflare: locked("miniflare"),
    workerdPackage: workerd,
    workerd: execFileSync(path.join(root, binary), ["--version"], { encoding: "utf8" }).trim(),
  };
  expect(installedNativeTools()).toEqual(installed);
  const candidate = { clean: true, commit: "a".repeat(40), tree: "b".repeat(40) };
  const hash = `sha256:${"c".repeat(64)}`;
  const proof = (tools) => ({
    commit: candidate.commit,
    tree: candidate.tree,
    surface: "native-local",
    lockfileDigest: hash,
    bundleDigest: hash,
    schemas: ["clockgrove", "clockgrove_auth", "clockgrove_management"],
    tools: { ...tools, postgres: "postgres (PostgreSQL) 18.6", pgvector: "0.8.7" },
    storageLoss: {
      persistedOwners: ["world", "space", "actor-agent"],
      persistedFiles: 3,
      removedFiles: 3,
      absentBeforeRestart: true,
    },
    comparison: "exact-all-world-auth-management-rows",
    beforeDigest: hash,
    afterDigest: hash,
    canonicalPreserved: true,
    duplicateCounts: "1|1|1|correlation-runtime",
    staleLocalReconciled: true,
    missingReadyRouteRefused: true,
    staleRequestEpochsRefused: true,
    pending: [
      "Actual missed/duplicate/reordered Queue or webhook effects",
      "Hosted qualification",
      "Independent exact-candidate review",
      "Full Wave 0 acceptance",
    ],
  });
  expect(validateNativeRecoveryProof(proof(installed), candidate, hash).tools.wrangler).toBe(
    installed.wrangler,
  );
  const earlier = { ...installed, wrangler: "4.156.2", miniflare: "5.20261102.0-beta" };
  expect(() => validateNativeRecoveryProof(proof(earlier), candidate, hash)).toThrow(
    "native recovery unsupported runtime/tool identity",
  );
});
