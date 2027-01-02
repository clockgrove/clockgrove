// CI guards nothing else exercises: the contract checker refuses drift, evidence never promotes an
// unobserved or failed command to a pass, Quality measures a pull request against the main it
// merges into, and deadlines settle termination-resistant descendants; the license check reads SPDX
// expressions, npm's legacy licenses array and exact-version verified records.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it, vi } from "vitest";
import { affectedTests, testPackages } from "../../scripts/ci/affected.mjs";
import { assertCommitOnMain } from "../../scripts/ci/candidate-on-main.mjs";
import { canonicalCommands } from "../../scripts/ci/canonical-commands.mjs";
import {
  changeScope,
  commandEnvironment,
  editedTierFiles,
  packageTests,
  RUNTIME_SHARES,
  runtimeFiles,
  shareCommands,
  TEST_SHARES,
  unitPackages,
  unrunNotice,
} from "../../scripts/ci/change-checks.mjs";
import { checklist, validateExitChecklist } from "../../scripts/ci/checklist.mjs";
import { deployDigest } from "../../scripts/ci/deploy-digest.mjs";
import {
  collectEvidence,
  fileInventory,
  readPassingReceipt,
  recordCommand,
  runArguments,
  validateEvidence,
} from "../../scripts/ci/evidence.mjs";
import {
  wave0Dispositions,
  wave0StagingUrl,
  writeWave0Manifest,
} from "../../scripts/ci/freeze-wave0.mjs";
import {
  installedNativeTools,
  validateNativeRecoveryProof,
} from "../../scripts/ci/native-recovery.mjs";
import { checkPage } from "../../scripts/ci/npm-page.mjs";
import {
  isNewRelease,
  nextRelease,
  registryPackageUrl,
  sameContents,
  untilServed,
} from "../../scripts/ci/npm-release.mjs";
import {
  CALIBRATION_REFERENCE_MS,
  fixtureEnvironment,
  fixtureWallTimeBound,
  hostWallTimeBound,
} from "../../scripts/ci/qualify-wave3-load-curves.mjs";
import {
  checkContractDrift,
  contractInventory,
  contractSources,
  contractVersion,
  PINNED_SOURCES,
  reviewedVocabularyDigest,
  SCENE_SPEC,
} from "../../scripts/contract-drift.mjs";
import { assertProjectionContracts } from "../../scripts/contract-vocabulary.mjs";
import { discoverPostgresTools } from "../../scripts/database/lib.mjs";
import {
  checkLicense,
  componentLicenses,
  lockedComponents,
  openAdvisories,
  verifySupplyChain,
} from "../../scripts/supply-chain.mjs";

it("npm releases only first or raised stable versions, even across a decimal boundary", () => {
  expect(registryPackageUrl("@clockgrove/client")).toBe(
    "https://registry.npmjs.org/%40clockgrove%2Fclient",
  );
  expect(registryPackageUrl("clockgrove")).toBe("https://registry.npmjs.org/clockgrove");
  const published = { "0.9.1": {}, "0.8.0": {} };
  expect(isNewRelease("0.1.0", {})).toBe(true);
  expect(isNewRelease("0.10.0", published)).toBe(true);
  expect(isNewRelease("0.9.1", published)).toBe(false);
  expect(isNewRelease("0.9.0", published)).toBe(false);
});

it("npm stable releases require one explicit compatibility choice", () => {
  const versions = { "1.9.9": {}, "1.10.2": {}, "2.0.0-rc.1": {} };
  expect(nextRelease(versions, "major")).toBe("2.0.0");
  expect(nextRelease(versions, "minor")).toBe("1.11.0");
  expect(nextRelease(versions, "patch")).toBe("1.10.3");
  for (const choice of [undefined, "auto", "1.0.0", "fix", "major,minor"])
    expect(() => nextRelease(versions, choice)).toThrow("choose major, minor or patch");
  expect(() => nextRelease({ "0.9.0": {} }, "major")).toThrow("Before 1.0");
});

it("npm releases raise the minor version only when contents beyond the stamped fields change", () =>
  inTemporary("clockgrove-npm-release-", async (directory) => {
    expect(nextRelease({})).toBe("0.1.0");
    expect(nextRelease({ "0.9.1": {}, "0.10.0": {}, "0.11.0-rc.1": {} })).toBe("0.11.0");
    const archive = async (name, manifest, body) => {
      const tree = path.join(directory, name, "package");
      await mkdir(tree, { recursive: true });
      await writeFile(path.join(tree, "package.json"), JSON.stringify(manifest));
      await writeFile(path.join(tree, "index.js"), body);
      execFileSync("tar", ["-czf", `${tree}.tgz`, "-C", path.dirname(tree), "package"]);
      return `${tree}.tgz`;
    };
    const released = await archive(
      "released",
      { name: "clockgrove", version: "0.7.0", clockgroveRevision: "a" },
      "1",
    );
    const restamped = await archive(
      "restamped",
      { name: "clockgrove", version: "0.8.0", clockgroveRevision: "b" },
      "1",
    );
    const changed = await archive("changed", { name: "clockgrove", version: "0.8.0" }, "2");
    expect(await sameContents(restamped, released, directory)).toBe(true);
    expect(await sameContents(changed, released, directory)).toBe(false);
  }));

it("npm publish resumes a partial launch only with identical archives", () =>
  inTemporary("clockgrove-resume-", async (directory) => {
    const file = (name) => path.join(directory, name);
    const version = "1.0.0";
    const staged = [
      { name: "@clockgrove/client", version, file: "client.tgz" },
      { name: "@clockgrove/media-factory", version, file: "factory.tgz" },
    ];
    await writeFile(file("release.json"), JSON.stringify(staged));
    await mkdir(file("package"));
    for (const entry of staged) {
      const repository = { url: "git+https://github.com/clockgrove/clockgrove.git" };
      await writeFile(
        file("package/package.json"),
        JSON.stringify({ name: entry.name, version, repository }),
      );
      execFileSync("tar", ["-czf", entry.file, "package"], { cwd: directory });
      const checksum = createHash("sha256")
        .update(await readFile(file(entry.file)))
        .digest("hex");
      await writeFile(file(entry.file + ".sha256"), checksum + "  " + entry.file + "\n");
    }
    await mkdir(file("packages/client/release"), { recursive: true });
    await writeFile(file("packages/client/release/check.mjs"), "");
    // Fake npm already accepted the client. Exercise the real publish CLI without network access.
    await writeFile(
      file("registry.mjs"),
      `
      import childProcess from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      const run = childProcess.execFileSync;
      let published = false;
      childProcess.execFileSync = (command, args, options) => {
        if (command !== "npm") return run(command, args, options);
        console.log(args[0], args.at(-1));
        published = true;
      };
      syncBuiltinESMExports();
      globalThis.fetch = async (url, options) => {
        if (options.method === "HEAD") return new Response();
        const name = decodeURIComponent(new URL(url).pathname.slice(1));
        const dist = { integrity: process.env.INTEGRITY, tarball: url + "/archive" };
        const versions = published || name === "@clockgrove/client" ? { "1.0.0": { dist } } : {};
        return Response.json({ name, versions });
      };
    `,
    );
    const resume = (integrity) =>
      execFileSync(
        process.execPath,
        [
          "--import",
          "./registry.mjs",
          path.join(root, "scripts/ci/npm-release.mjs"),
          "publish",
          directory,
        ],
        {
          cwd: directory,
          encoding: "utf8",
          stdio: "pipe",
          env: { ...process.env, INTEGRITY: integrity },
        },
      );
    const digest = createHash("sha512")
      .update(await readFile(file("client.tgz")))
      .digest("base64");
    expect(
      resume("sha512-" + digest)
        .trim()
        .split("\n"),
    ).toEqual([
      "publish " + file("factory.tgz"),
      "npm serves @clockgrove/client@1.0.0",
      "npm serves @clockgrove/media-factory@1.0.0",
    ]);
    expect(() => resume("sha512-different")).toThrow("integrity mismatch");
  }));

it("a release waits until npm lists its version and serves the archive", async () => {
  const listing = (versions) => async () => Response.json({ name: "clockgrove", versions });
  const dist = { tarball: "https://registry.npmjs.org/clockgrove/-/clockgrove-0.8.0.tgz" };
  const answers = [
    async () => {
      throw new TypeError("fetch failed");
    },
    async () => new Response(null, { status: 503 }),
    listing({ "0.7.0": {} }),
    listing({ "0.8.0": { dist } }),
    async () => new Response(null, { status: 404 }),
    listing({ "0.8.0": { dist } }),
    async (url, { method }) =>
      new Response(null, { status: `${method} ${url}` === `HEAD ${dist.tarball}` ? 200 : 500 }),
  ];
  vi.stubGlobal("fetch", (...request) => answers.shift()(...request));
  try {
    await untilServed("clockgrove", "0.8.0", 1);
  } finally {
    vi.unstubAllGlobals();
  }
  expect(answers).toHaveLength(0);
});

it("npm build stages a new world pin for a deploy-only change and none for docs", () =>
  inTemporary("clockgrove-deploy-release-", async (directory) => {
    const file = (name) => path.join(directory, name);
    const put = async (name, body = "") => {
      await mkdir(path.dirname(file(name)), { recursive: true });
      await writeFile(file(name), body);
    };
    const git = (...args) => execFileSync("git", args, { cwd: directory, encoding: "utf8" }).trim();
    const commit = (name) => {
      git("add", name);
      git("-c", "user.name=Fixture", "-c", "user.email=test@example.org", "commit", "-qm", name);
      return git("rev-parse", "HEAD");
    };
    git("init", "-q");
    await symlink(path.join(root, "node_modules"), file("node_modules"), "dir");
    // Run the real toolchain packer with tiny, fixed bundle inputs.
    for (const name of [
      "scripts/ci/npm-release.mjs",
      "scripts/ci/deploy-digest.mjs",
      "scripts/boundary-run.mjs",
      "scripts/contract-drift.mjs",
      "scripts/feature-lists.mjs",
      "scripts/check-test-budget.mjs",
      "packages/world-toolchain/release/pack.mjs",
      "packages/world-toolchain/lighthouse.png",
      "packages/world-toolchain/package.json",
      "apps/media-factory/package.json",
      "packages/client/package.json",
      "packages/create-clockgrove/package.json",
      "package.json",
    ])
      await put(name, await readFile(path.join(root, name)));
    await put("tsconfig.base.json", "{}");
    await put(
      "packages/contracts/src/scene-versions.ts",
      "export const SCENE_PROTOCOL_VERSION = 1;",
    );
    await put(
      "packages/world-toolchain/release/local-world.mjs",
      "export function stageLocalWorld() {}",
    );
    for (const name of [
      "scripts/ci/select-candidate.mjs",
      "scripts/infra-plan.mjs",
      "scripts/test-cloud.mjs",
      "scripts/ci/build.mjs",
      "scripts/ci/build-metadata.mjs",
      "scripts/database/migrate.mjs",
      "apps/runtime/src/cloudflare-entry.ts",
      "apps/runtime/local/mcp-fixture-entry.ts",
      "vitest.workspace.ts",
      "scripts/test-file-limit.mjs",
      "packages/world-toolchain/src/clockgrove.mjs",
      "packages/world-toolchain/src/play.ts",
      "packages/world-toolchain/src/play-api.d.ts",
      "packages/world-toolchain/src/web.mjs",
      "packages/world-toolchain/README.md",
      "packages/simulator/cli/worker.ts",
      "templates/game-target/src/main.ts",
      "templates/game-target/index.html",
      "worlds/fixture/manifest.json",
      "worlds/fixture/README.md",
      "worlds/fixture/resources/pack.json",
      "worlds/fixture/reference/runtime.json",
      "LICENSE",
      "LICENSES/PostgreSQL.txt",
      "packages/client/release/verify.mjs",
      "packages/client/release/check.mjs",
    ])
      await put(name);
    await put("scripts/world-deploy.mjs", 'import "./ci/deploy.mjs";');
    await put("scripts/ci/deploy.mjs", "export const disposable = false;");
    const config = "packages/kernel/vitest.config.ts";
    const helper = "packages/kernel/settings.ts";
    const local = "infra/wrangler/local.json";
    await put(config, 'export { default } from "./settings";');
    await put(helper, "export default {};");
    await put(local, "{}");
    // Only the generator embeds the selected toolchain. The client never changes.
    for (const name of ["client", "create-clockgrove", "media-factory"])
      await put(
        name === "media-factory"
          ? "scripts/ci/media-factory-pack.mjs"
          : `packages/${name}/release/pack.mjs`,
        `
        import { execFileSync } from "node:child_process";
        import { createHash } from "node:crypto";
        import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
        const [, , output, toolchain] = process.argv;
        const source = import.meta.filename.endsWith("media-factory-pack.mjs") ? "../../apps/media-factory/package.json" : "../package.json";
        const { name, version, repository } = JSON.parse(readFileSync(new URL(source, import.meta.url)));
        const manifest = { name, version, repository };
        if (name === "@clockgrove/media-factory")
          manifest.clockgroveRevision = execFileSync("git", ["rev-parse", "HEAD"], {encoding:"utf8"}).trim();
        mkdirSync(output + "/package", { recursive: true });
        if (toolchain) {
          copyFileSync(toolchain, output + "/package/toolchain.tgz");
          manifest.dependencies = { clockgrove: JSON.parse(execFileSync("tar", ["-xzOf", toolchain, "package/package.json"])).version };
        }
        writeFileSync(output + "/package/package.json", JSON.stringify(manifest));
        const archive = name.replace("@", "").replace("/", "-") + "-" + version + ".tgz";
        execFileSync("tar", ["-czf", archive, "package"], { cwd: output });
        const digest = createHash("sha256").update(readFileSync(output + "/" + archive)).digest("hex");
        writeFileSync(output + "/" + archive + ".sha256", digest + "  " + archive + "\\n");
      `,
      );
    await put(
      "registry.mjs",
      `
      import { readFileSync } from "node:fs";
      import childProcess from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      const releases = new Map();
      for (const dir of ["initial", "deploy", "docs", "local", "config", "helper"]) {
        if (dir === process.argv[3]) break;
        for (const entry of JSON.parse(readFileSync(dir + "/release.json")))
          releases.set(entry.name, { ...entry, path: process.cwd() + "/" + dir + "/" + entry.file });
      }
      globalThis.fetch = async url => {
        const name = decodeURIComponent(new URL(url).pathname.slice(1));
        const latest = releases.get(name);
        return Response.json({ name, versions: latest ? { [latest.version]: {} } : {} });
      };
      const run = childProcess.execFileSync;
      childProcess.execFileSync = (command, args, options) => {
        if (command !== "npm") return run(command, args, options);
        const latest = [...releases.values()].find(r => args[1] === r.name + "@" + r.version);
        run("cp", [latest.path, options.cwd]);
        return latest.file;
      };
      syncBuiltinESMExports();
    `,
    );
    const build = async (output) => {
      execFileSync(
        process.execPath,
        ["--import", "./registry.mjs", "scripts/ci/npm-release.mjs", "build", output],
        {
          cwd: directory,
          env: { ...process.env, GITHUB_OUTPUT: file("output"), npm_config_offline: "true" },
        },
      );
      return JSON.parse(await readFile(file(`${output}/release.json`)));
    };
    commit(".");
    await build("initial");
    await put("scripts/ci/deploy.mjs", "export const disposable = true;");
    const revision = commit("scripts/ci/deploy.mjs");
    expect(await build("deploy")).toEqual([
      {
        name: "@clockgrove/media-factory",
        version: "0.2.0",
        file: "clockgrove-media-factory-0.2.0.tgz",
      },
      { name: "clockgrove", version: "0.2.0", file: "clockgrove-0.2.0.tgz" },
      { name: "create-clockgrove", version: "0.2.0", file: "create-clockgrove-0.2.0.tgz" },
    ]);
    const manifest = execFileSync("tar", [
      "-xzOf",
      file("deploy/clockgrove-0.2.0.tgz"),
      "package/package.json",
    ]);
    expect(JSON.parse(manifest).clockgroveRevision).toBe(revision);
    await put("docs/release.md", "How to deploy");
    commit("docs/release.md");
    expect(await build("docs")).toEqual([]);
    await put(local, '{"name":"local"}');
    commit(local);
    expect(await build("local")).toEqual([]);
    await put(config, 'import settings from "./settings"; export default { ...settings };');
    commit(config);
    expect(await build("config")).toEqual([
      {
        name: "@clockgrove/media-factory",
        version: "0.3.0",
        file: "clockgrove-media-factory-0.3.0.tgz",
      },
      { name: "clockgrove", version: "0.3.0", file: "clockgrove-0.3.0.tgz" },
      { name: "create-clockgrove", version: "0.3.0", file: "create-clockgrove-0.3.0.tgz" },
    ]);
    await put(helper, 'export default { test: { name: "kernel" } };');
    commit(helper);
    expect(await build("helper")).toEqual([
      {
        name: "@clockgrove/media-factory",
        version: "0.4.0",
        file: "clockgrove-media-factory-0.4.0.tgz",
      },
      { name: "clockgrove", version: "0.4.0", file: "clockgrove-0.4.0.tgz" },
      { name: "create-clockgrove", version: "0.4.0", file: "create-clockgrove-0.4.0.tgz" },
    ]);
    // An archive-only change needs a new pin even when deploy inputs stayed the same.
    const packer = "scripts/ci/media-factory-pack.mjs";
    await put(
      packer,
      (await readFile(file(packer), "utf8")).replace(
        "const manifest = { name,",
        "const manifest = { description: 'new factory', name,",
      ),
    );
    commit(packer);
    expect(await build("factory")).toEqual([
      {
        name: "@clockgrove/media-factory",
        version: "0.5.0",
        file: "clockgrove-media-factory-0.5.0.tgz",
      },
      { name: "clockgrove", version: "0.5.0", file: "clockgrove-0.5.0.tgz" },
      { name: "create-clockgrove", version: "0.5.0", file: "create-clockgrove-0.5.0.tgz" },
    ]);
    // The digest follows a contract's meaning at the commit, not its text or the checkout.
    const contract = "packages/contracts/src/channels.ts";
    await put(contract, "export type Channel = 1;");
    const before = await deployDigest(directory, commit(contract));
    await put(contract, "// Reworded\nexport type Channel = (1)");
    expect(await deployDigest(directory, commit(contract))).toBe(before);
    await put(contract, "export type Channel = 2;");
    expect(await deployDigest(directory, "HEAD")).toBe(before);
    expect(await deployDigest(directory, commit(contract))).not.toBe(before);
  }));

it("npm releases reject relative srcset candidates despite an absolute fallback", () =>
  inTemporary("clockgrove-npm-page-", async (directory) => {
    const client = "packages/client";
    const manifest = JSON.parse(await readFile(path.join(root, client, "package.json"), "utf8"));
    const archive = path.join(directory, "client.tgz");
    await mkdir(path.join(directory, "package"));
    const url = "https://example.com/icon.png";
    for (const image of [
      `<source srcset="${url} 1x, ./dark.png 2x"><img src="${url}">`,
      `<img src="${url}" srcset="${url} 1x, ./dark.png 2x">`,
    ]) {
      await writeFile(path.join(directory, "package/README.md"), `<picture>${image}</picture>`);
      execFileSync("tar", ["-czf", archive, "package"], { cwd: directory });
      expect(() => checkPage(archive, manifest, client)).toThrow(
        '@clockgrove/client: expected an absolute README URL, got "./dark.png"',
      );
    }
  }));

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
// A repository on `main` holding what the contract checks read: the contract sources, the scene
// specification and its other pinned sources.
const inContractRepository = (operation) =>
  inTemporary("clockgrove-contracts-", async (directory) => {
    for (const name of ["packages/contracts/src", SCENE_SPEC, ...PINNED_SOURCES]) {
      await mkdir(path.dirname(path.join(directory, name)), { recursive: true });
      await cp(path.join(root, name), path.join(directory, name), { recursive: true });
    }
    const git = (...args) => {
      const identity = ["-c", "user.name=ci", "-c", "user.email=ci@example.invalid"];
      const result = run("git", [...identity, ...args], directory);
      expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
      return result.stdout.trim();
    };
    const commit = (message) => {
      git("add", "-A");
      git("commit", "-qm", message);
      return git("rev-parse", "HEAD");
    };
    const append = (name, text) =>
      writeFile(path.join(directory, name), `${text}\n`, { flag: "a" });
    git("init", "-qb", "main");
    return operation({ directory, git, commit, append, base: commit("base") });
  });
const contract = (name) => `packages/contracts/src/${name}`;
it("no committed file holds a hash of a contract file", async () => {
  const sha256 = (text) => createHash("sha256").update(text).digest("hex");
  const files = await contractInventory(root);
  const texts = Object.keys(files).map((name) => readFile(path.join(root, contract(name)), "utf8"));
  const hashes = [
    ...Object.values(files),
    ...(await Promise.all(texts)).map(sha256),
    contractVersion(files).slice("sha256:".length),
  ];
  expect(hashes.length).toBeGreaterThan(100);
  const found = spawnSync("git", ["grep", "-lF", "-f", "-"], {
    cwd: root,
    input: hashes.join("\n"),
    encoding: "utf8",
  });
  // git grep exits 1 when nothing matches.
  expect([found.status, found.stdout, found.stderr]).toEqual([1, "", ""]);
});
// The literal is what the version was for these sources when the digests were still committed.
it("the contract version of the same contracts keeps its value", () =>
  inTemporary("clockgrove-contract-version-", async (directory) => {
    await mkdir(path.join(directory, contract("graph")), { recursive: true });
    await writeFile(
      path.join(directory, contract("channels.ts")),
      'export type Channel = "a" | "b";\n',
    );
    await writeFile(
      path.join(directory, contract("graph/index.ts")),
      "export interface Graph {\n  readonly nodes: readonly string[];\n}\n",
    );
    expect(contractVersion(await contractInventory(directory))).toBe(
      "sha256:73990579ff56811e667dc1618541ccf2fc5715202f5a582e0b45ae75a07af67e",
    );
  }));
it("the drift check names each contract that changed since the base, wherever it runs", () =>
  inContractRepository(async ({ directory, git, commit, append, base }) => {
    const check = (environment) => {
      const { CONTRACT_BASE_COMMIT, PENDULUM_BASE_SHA, GITHUB_ACTIONS, ...env } = process.env;
      const script = path.join(root, "scripts/contract-drift.mjs");
      const result = spawnSync("node", [script, directory], {
        encoding: "utf8",
        env: { ...env, ...environment },
      });
      const lines = result.stdout.split("\n").filter((line) => /^(?: {2}|::)/u.test(line));
      return { status: result.status, lines, stderr: result.stderr };
    };
    // Nothing to compare with is a failure, never a pass.
    const alone = check({});
    expect(alone.status).not.toBe(0);
    expect(alone.stderr).toContain("no base commit to compare with");
    // Reprinting every source changes no contract.
    const { version } = await checkContractDrift(directory, base);
    const sources = path.join(directory, contract(""));
    for (const name of await readdir(sources, { recursive: true })) {
      if (!name.endsWith(".ts")) continue;
      const text = await readFile(path.join(sources, name), "utf8");
      const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
      const printed = ts.createPrinter({ removeComments: true }).printFile(file);
      await writeFile(path.join(sources, name), printed);
    }
    expect(await checkContractDrift(directory, base)).toMatchObject({ version, changed: [] });
    git("reset", "-q", "--hard");
    // A developer's machine: uncommitted and untracked changes against origin/main.
    git("update-ref", "refs/remotes/origin/main", base);
    git("checkout", "-qb", "change");
    await append(contract("channels.ts"), "export type Added = 1;");
    await append(contract("drift.ts"), "export type Drift = 1;");
    await rm(path.join(directory, contract("graph/proposals.ts")));
    const named = [
      `changed ${contract("channels.ts")}`,
      `added ${contract("drift.ts")}`,
      `removed ${contract("graph/proposals.ts")}`,
    ];
    const local = named.map((line) => `  ${line}`);
    expect(check({})).toMatchObject({ status: 0, lines: local });
    expect((await checkContractDrift(directory, base)).version).not.toBe(version);
    // A pull request's and the merge queue's commit against its first parent, a main that moved.
    commit("change");
    git("checkout", "-q", "main");
    await append(contract("client.ts"), "export type OnMain = 1;");
    const main = commit("main moved");
    git("merge", "-q", "--no-ff", "--no-edit", "change");
    expect(check({ CONTRACT_BASE_COMMIT: main, GITHUB_ACTIONS: "true" })).toMatchObject({
      status: 0,
      lines: [...local, `::notice title=Contracts changed::${named.join(", ")}`],
    });
  }));
it("a scene protocol or successor vocabulary change needs its specification change", () =>
  inContractRepository(async ({ directory, git, append, base }) => {
    const checks = async () => {
      await checkContractDrift(directory, base);
      // checkContractVocabulary's pin, without its negative controls, which pnpm check runs.
      const pinned = await reviewedVocabularyDigest(directory, base);
      assertProjectionContracts(await contractSources(directory), pinned);
    };
    await checks();
    // The specification is checked out with CRLF, which is no edit of it.
    git("config", "core.autocrlf", "true");
    await rm(path.join(directory, SCENE_SPEC));
    git("checkout", "--", SCENE_SPEC);
    expect(await readFile(path.join(directory, SCENE_SPEC), "utf8")).toContain("\r\n");
    // A pinned source outside the contracts, one inside, and a new scene file no list names.
    for (const [name, text, refusal] of [
      ["packages/client/src/scene-stream.ts", "export const added = 1;", "scene-stream.ts changed"],
      [contract("scene-connection.ts"), "export type Added = 1;", "scene-connection.ts changed"],
      [contract("scene-added.ts"), "export type Added = 1;", "successor scene vocabulary changed"],
    ]) {
      await append(name, text);
      await expect(checks()).rejects.toThrow(refusal);
      await expect(checks()).rejects.toThrow(SCENE_SPEC);
      await append(SCENE_SPEC, "The protocol gains a declaration.");
      await checks();
      git("reset", "-q", "--hard");
      git("clean", "-qfd");
    }
  }));
// Neighbouring contracts, then neighbouring scene contracts with their specification changes.
it("branches that each change a different contract merge with plain git", () =>
  inContractRepository(async ({ directory, git, commit, append, base }) => {
    const spec = path.join(directory, SCENE_SPEC);
    const specification = await readFile(spec, "utf8");
    const changes = {
      a: ["channels.ts", "scene-connection.ts", `<!-- a -->\n${specification}`],
      b: ["client.ts", "scene-interactions.ts", `${specification}\n<!-- b -->\n`],
    };
    for (const [branch, [plain, scene, text]] of Object.entries(changes)) {
      git("checkout", "-qb", branch, base);
      for (const name of [plain, scene])
        await append(contract(name), `export type Race${branch} = "${branch}";`);
      await writeFile(spec, text);
      await checkContractDrift(directory, base);
      commit(branch);
    }
    git("checkout", "-q", "main");
    for (const branch of ["a", "b"]) git("merge", "-q", "--no-ff", "--no-edit", branch);
    expect(git("status", "--porcelain")).toBe("");
    expect((await checkContractDrift(directory, base)).changed).toEqual(
      ["channels.ts", "client.ts", "scene-connection.ts", "scene-interactions.ts"].map(
        (name) => `changed ${contract(name)}`,
      ),
    );
  }));
it("an evidence run takes a job's own deadline in whole minutes", () =>
  expect(runArguments(["--timeout-minutes", "110", "out", "q", "pnpm", "x"]).options).toEqual({
    timeoutMs: 110 * 60_000,
  }));
it(
  "evidence binds receipts to the observed command and never promotes an unobserved outcome",
  () =>
    inTemporary("clockgrove-evidence-journey-", async (directory) => {
      expect(await recordCommand(directory, "node-version", ["node", "--version"])).toBe(0);
      const manifest = await collectEvidence(directory, execution);
      const files = await contractInventory(root);
      expect(manifest.versions.contracts).toEqual({ version: contractVersion(files), files });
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
              world: { id: "clockgrove.test-world", packVersion: "1.0.0" },
              clockgroveCommit: manifest.candidate.commit,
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
            world: { id: "clockgrove.test-world", packVersion: "1.0.0" },
            clockgroveCommit: manifest.candidate.commit,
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
// Issue 725: a pull request runs the advisory lookup only when it changes the lockfile, and the
// infrastructure checks only when it changes infrastructure, a script they import included.
it("a change runs the supply-chain and infrastructure checks only when it touches them", () => {
  const names = (files) => shareCommands("checks", changeScope(files)).map(([name]) => name);
  expect(names(["README.md", "packages/kernel/src/index.ts"])).toEqual(["check", "verify-docs"]);
  expect(names(["pnpm-lock.yaml"])).toEqual(["check", "verify-docs", "supply-chain"]);
  // The world reader names its root with `new URL("../..", import.meta.url)`, a directory.
  for (const file of [
    "infra/main.tf",
    "tests/cloud/a.test.mjs",
    "scripts/lib/opentofu.mjs",
    "scripts/world/repository.mjs",
  ])
    expect(names([file])).toEqual([
      "check",
      "verify-docs",
      "infra-validate",
      "infra-plan",
      "test-cloud",
    ]);
  expect(names(undefined)).toHaveLength(6);
  expect(shareCommands("checks", changeScope(["infra/main.tf"])).at(-1)).toEqual([
    "test-cloud",
    ["pnpm", "run", "test:cloud", "ci", "--world", "worlds/fixture"],
  ]);
  expect(shareCommands("tests", changeScope([]))).toHaveLength(1);
  expect(shareCommands("runtime", changeScope([]))).toHaveLength(1);
});
// Issue 726: tier 0 runs the suites Turborepo never caches only when the change can affect them.
it("a change runs the runtime, database and replay suites only when it affects their packages", () => {
  const names = (share, suites) =>
    shareCommands(share, changeScope([]), suites).map(([name]) => name);
  const none = { runtime: false, database: false, replay: false };
  expect(names("tests", none)).toEqual(["test"]);
  expect(names("runtime", none)).toEqual([]);
  expect(names("database", none)).toEqual([]);
  const runtime = { runtime: true, database: true, replay: false };
  // Issue 1146: test-runtime runs in its own share, beside the tests share rather than after it.
  expect(names("tests", runtime)).toEqual(["test"]);
  expect(names("runtime", runtime)).toEqual(["test-runtime"]);
  const files = ["a", "b", "c"].map((name) => `apps/runtime/test/${name}.postgres.test.ts`);
  const shares = (selected) =>
    RUNTIME_SHARES.map((name) => shareCommands(name, changeScope([]), runtime, selected));
  expect(shares(files)).toEqual(
    files.map((file) => [["test-runtime-edited", ["pnpm", "run", "test:runtime", file]]]),
  );
  expect(shares(files.slice(0, 2))[2]).toEqual([]);
  expect(shares([])).toEqual([[], [], []]);
  expect(
    shareCommands("database", changeScope(["tests/database/seed.sql"]), runtime, [])[0],
  ).toEqual(["test-db", ["pnpm", "run", "test:db", "--database-only"]]);
  expect(names("database", runtime)).toEqual(["db-verify"]);
  expect(names("database", { ...none, replay: true })).toEqual(["test-replay"]);
});
it("each package's tests run in exactly one share, and only those a change can affect", () => {
  const all = testPackages();
  const filters = (packages) =>
    TEST_SHARES.flatMap((share) =>
      packageTests(share, packages).flatMap(([, argv]) =>
        argv.flatMap((argument) => argument.split("--filter=")[1] ?? []),
      ),
    );
  const units = unitPackages()
    .map((pkg) => pkg.name)
    .sort();
  expect(filters(all).sort()).toEqual(units);
  expect(filters(undefined).sort()).toEqual(units);
  expect(filters(["clockgrove", "create-clockgrove", "@clockgrove/game-target"])).toEqual([]);
  expect(filters(["@clockgrove/kernel"])).toEqual(["@clockgrove/kernel"]);
  // testkit's tests read the whole checkout; a scripts change can reach every package's tests.
  expect(affectedTests([], ["docs/README.md"])).toEqual(["@clockgrove/testkit"]);
  expect(affectedTests([], ["scripts/test-tiers.mjs"])).toEqual(all);
  // domain's check reads kernel, which it does not depend on (turbo.json).
  expect(affectedTests(["@clockgrove/kernel"], [])).toContain("@clockgrove/domain");
});
it("a change runs the tier 1 files it edits before the merge and names the tier 2 files it cannot", () =>
  inTemporary("clockgrove-edited-tiers-", async (directory) => {
    const lists = {
      "apps/runtime": {
        "test/journey.postgres.test.ts": 1,
        "test/deleted.postgres.test.ts": 1,
        "test/contract.test.ts": 0,
        "test/quick.postgres.test.ts": 0,
        "test/year.long-run.test.ts": 2,
        "test/outage.postgres.test.ts": 2,
      },
      "packages/simulator": { "test/cli/scenario.test.ts": 1 },
      tests: { "infra/configuration.test.ts": 1, "ci/control.test.mjs": 1 },
    };
    for (const [list, files] of Object.entries(lists)) {
      await mkdir(path.join(directory, list), { recursive: true });
      const tiers = Object.entries(files).map(([file, tier]) => [file, { tier }]);
      await writeFile(
        path.join(directory, list, "test-tiers.json"),
        JSON.stringify(Object.fromEntries(tiers)),
      );
      if (list !== "tests")
        await writeFile(
          path.join(directory, list, "package.json"),
          JSON.stringify({ scripts: { test: "vitest run" } }),
        );
      for (const file of Object.keys(files).filter((file) => !file.includes("deleted"))) {
        await mkdir(path.dirname(path.join(directory, list, file)), { recursive: true });
        await writeFile(path.join(directory, list, file), "");
      }
    }
    const edited = (...files) => editedTierFiles(files, directory);
    const suites = { runtime: true, database: false, replay: false };
    const quick = "apps/runtime/test/quick.postgres.test.ts";
    expect(runtimeFiles(["apps/runtime/src/a.ts"], directory)).toEqual([]);
    expect(runtimeFiles([quick, "apps/runtime/test/journey.postgres.test.ts"], directory)).toEqual([
      quick,
    ]);
    const commands = (share, tier1) => shareCommands(share, changeScope([]), suites, [], tier1);
    const journey = "apps/runtime/test/journey.postgres.test.ts";
    const runtime = edited(journey, "apps/runtime/test/deleted.postgres.test.ts");
    expect(runtime).toEqual({ tier1: { "apps/runtime": [journey] }, unrun: [] });
    expect(commands("runtime", runtime.tier1)).toEqual([
      ["test-tier1-runtime", ["pnpm", "run", "test:runtime", journey]],
    ]);
    expect(commands("tests", runtime.tier1)).toEqual(commands("tests", {}));
    // Named files run whatever the tier, and with none selected a name matching no file fails.
    const environment = { PATH: process.env.PATH, CLOCKGROVE_TEST_TIER: "0" };
    expect(commandEnvironment("test-tier1-runtime", environment)).not.toHaveProperty(
      "CLOCKGROVE_TEST_TIER",
    );

    // Source and tier 0 test edits select no tier 1 file: database selection is by name too.
    const source = edited("apps/runtime/src/world.ts", "apps/runtime/test/contract.test.ts");
    expect(source).toEqual({ tier1: {}, unrun: [] });
    expect(commands("runtime", source.tier1)).toEqual([]);
    expect(editedTierFiles(undefined, directory)).toEqual({ tier1: {}, unrun: [] });

    // A package's tier 1 file is named to that package's test script, in the tests share.
    const scenario = edited("packages/simulator/test/cli/scenario.test.ts");
    expect(commands("tests-toolchain", scenario.tier1).slice(1)).toEqual([
      [
        "test-tier1-packages/simulator",
        ["pnpm", "--filter", "./packages/simulator", "run", "test", "test/cli/scenario.test.ts"],
      ],
    ]);
    expect(commands("runtime", scenario.tier1)).toEqual([]);

    // A tier 2 edit selects nothing and is named with the Qualification job that runs it.
    const year = "apps/runtime/test/year.long-run.test.ts";
    const outage = "apps/runtime/test/outage.postgres.test.ts";
    const nightly = edited(year, outage);
    expect(nightly).toEqual({
      tier1: {},
      unrun: [
        [year, 2],
        [outage, 2],
      ],
    });
    const notice = unrunNotice(nightly.unrun);
    expect(notice).toContain(`\`${year}\` (tier 2): nightly Qualification, job \`long-run\``);
    expect(notice).toContain(
      `\`${outage}\` (tier 2): nightly Qualification, job \`qualification-commands\``,
    );
    expect(notice).toContain("-f only=<job>");
    expect(unrunNotice([])).toBe("");

    const files = ["tests/infra/configuration.test.ts", "tests/ci/control.test.mjs"];
    expect(commands("tests-toolchain", edited(...files).tier1).at(-1)).toEqual([
      "test-tier1-tests",
      ["pnpm", "--filter", "./packages/testkit", "run", "test", ...files],
    ]);
  }));
it("infra validation runs tier 0 and names the edited journey separately", () => {
  const environment = { PATH: process.env.PATH, CLOCKGROVE_TEST_TIER: "0" };
  expect(commandEnvironment("test", environment).CLOCKGROVE_TEST_TIER).toBe("0");
  expect(commandEnvironment("test", { PATH: process.env.PATH }).CLOCKGROVE_TEST_TIER).toBe("0");
  const validate = commandEnvironment("infra-validate", environment);
  expect(validate.CLOCKGROVE_TEST_TIER).toBe("0");
  const { CLOCKGROVE_TEST_TIER: _tier, ...untiered } = process.env;
  const infraFiles = (env) =>
    execFileSync(
      path.join(root, "node_modules/.bin/vitest"),
      ["list", "--filesOnly", "--config", "vitest.workspace.ts", "--project", "infra"],
      { cwd: root, encoding: "utf8", env: { ...untiered, ...env } },
    );
  expect(infraFiles(environment)).not.toContain("tests/infra/configuration.test.ts");
  expect(infraFiles(validate)).not.toContain("tests/infra/configuration.test.ts");
  expect(infraFiles(commandEnvironment("test-tier1-tests", environment))).toContain(
    "tests/infra/configuration.test.ts",
  );
});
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
// A command that ignores SIGTERM and never exits: the deadline still settles it (recordCommand
// returns only once the process is gone) and its receipt says unknown, never passed. That a whole
// descendant tree is killed after the grace is proven by tests/infra/configuration.test.ts,
// "stops a tofu that never returns"; an earlier form of this test observed a grandchild's socket
// and failed with an empty log whenever a loaded runner was slow to start it.
it("a CI deadline settles a termination-resistant command without promoting the timeout to pass", () =>
  inTemporary("clockgrove-deadline-", async (directory) => {
    const stalled = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);";
    expect(
      await recordCommand(directory, "stalled", [process.execPath, "-e", stalled], {
        timeoutMs: 500,
        killGraceMs: 200,
      }),
    ).not.toBe(0);
    const receipt = JSON.parse(await readFile(path.join(directory, "stalled.result.json"), "utf8"));
    expect(receipt).toMatchObject({ status: "unknown", errorCode: "ETIMEDOUT" });
  }));
it("retains completed native progress when a bounded child is interrupted", () =>
  inTemporary("clockgrove-native-progress-", async (directory) => {
    const parent = `
      import { ownedSubprocess } from "./scripts/lib/subprocess.mjs";
      const result = await ownedSubprocess(process.execPath, ["-e", process.argv[1]], {
        tee: true, maxBuffer: 64,
      });
      if (result.signal === "SIGTERM" && !result.error) process.exitCode = 23;
      else if (result.error?.code === "ENOBUFS") process.exitCode = 24;
    `;
    const record = (name, child) =>
      recordCommand(directory, name, [
        process.execPath,
        "--input-type=module",
        "-e",
        parent,
        child,
      ]);
    expect(
      await record(
        "interrupted",
        "process.stdout.write('completed plan\\n', () => process.kill(process.pid, 'SIGTERM'))",
      ),
    ).toBe(23);
    expect(await readFile(path.join(directory, "interrupted.log"), "utf8")).toBe(
      "completed plan\n",
    );
    expect(await record("oversized", "process.stdout.write('x'.repeat(65))")).toBe(24);
    expect(await readFile(path.join(directory, "oversized.log"), "utf8")).toBe("");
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
      "MIT or GPL-2.0",
      "MIT and GPL-2.0",
      "MIT with LLVM-exception",
      "MIT Or ISC",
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
// #691: a failed, refused or truncated registry read is retried with a fresh body, then named as
// the registry's failure, not the package's.
it("registry reads retry transport failures and truncated bodies, then report the registry", () =>
  inTemporary("clockgrove-registry-", async (directory) => {
    await writeFile(
      path.join(directory, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'\n\npackages:\n\n  left-pad@1.3.0:\n    resolution: {integrity: sha512-x}\n\nsnapshots:\n\n  left-pad@1.3.0: {}\n",
    );
    let answers = [];
    const hits = [];
    const server = createServer((request, response) => {
      hits.push(request.url);
      const body = answers.shift() ?? 503;
      if (typeof body === "number") response.writeHead(body).end();
      else response.writeHead(200, { "content-type": "application/json" }).end(body);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const registryUrl = `http://127.0.0.1:${server.address().port}`;
    try {
      answers = [
        503,
        '{"name":"left-pad","vers',
        '{"name":"left-pad","version":"1.3.0","license":"WTFPL"}',
      ];
      const components = await lockedComponents(directory, { registryUrl, delayMs: 1 });
      expect(components.map((component) => [component["bom-ref"], component.licenses])).toEqual([
        ["left-pad@1.3.0", [{ expression: "WTFPL" }]],
      ]);
      expect(hits).toEqual(Array(3).fill("/left-pad/1.3.0"));
      hits.length = 0;
      answers = [];
      const failure = await lockedComponents(directory, { registryUrl, delayMs: 1 }).catch(
        (error) => error,
      );
      expect(failure.message).toMatch(
        new RegExp(
          `^registry unavailable: left-pad@1\\.3\\.0 at ${registryUrl}/left-pad/1\\.3\\.0: curl: \\(22\\) [^\\n]*returned error: 503$`,
          "u",
        ),
      );
      expect(hits).toHaveLength(5);
      // A package the registry does not know is no blip: one request, and not "unavailable".
      hits.length = 0;
      answers = [404];
      const missing = await lockedComponents(directory, { registryUrl, delayMs: 1 }).catch(
        (error) => error,
      );
      expect(missing.message).toMatch(
        /^registry read failed: left-pad@1\.3\.0 at \S+: curl: \(22\) [^\n]*returned error: 404$/u,
      );
      expect(hits).toHaveLength(1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }));
it("the nightly scopes write their evidence into a directory that does not exist yet", () =>
  inTemporary("clockgrove-scopes-", async (directory) => {
    await writeFile(
      path.join(directory, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'\n\npackages:\n\n  left-pad@1.3.0:\n    resolution: {integrity: sha512-x}\n\nsnapshots:\n\n  left-pad@1.3.0: {}\n",
    );
    const server = createServer((request, response) =>
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(
          request.method === "POST"
            ? "{}"
            : '{"name":"left-pad","version":"1.3.0","license":"MIT"}',
        ),
    );
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const registryUrl = `http://127.0.0.1:${server.address().port}`;
    try {
      for (const [scope, files] of [
        ["advisories", ["supply-chain.json", "vulnerabilities.json"]],
        ["licenses", ["licenses.json", "sbom.json", "supply-chain.json"]],
      ]) {
        const output = path.join(directory, scope, "evidence");
        // licenses also runs the working-tree checks, which this directory (no git, no workspace)
        // fails; the registry parts and their evidence are what this test reads.
        const failure = await verifySupplyChain(directory, output, scope, {
          registryUrl,
          delayMs: 1,
        }).then(
          () => "",
          (error) => error.message.split("\n")[0],
        );
        expect(failure).toBe(
          scope === "licenses"
            ? "supply-chain failures: dependency policy, complete-tree secrets, provenance inventory"
            : "",
        );
        expect((await readdir(output)).sort()).toEqual(files);
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }));
it("a release candidate's commit must be on main, not only a run on a ref named main", async () => {
  const [tip, landed, elsewhere, beyond] = ["a", "b", "c", "d"].map((digit) => digit.repeat(40));
  // compare/<candidate>...<main head> as GitHub answers it; `beyond` is a commit ahead of main's
  // head (a branch off main), so main's head is behind it.
  const comparisons = {
    [landed]: { status: "ahead", merge_base_commit: { sha: landed } },
    [tip]: { status: "identical", merge_base_commit: { sha: tip } },
    [elsewhere]: { status: "diverged", merge_base_commit: { sha: landed } },
    [beyond]: { status: "behind", merge_base_commit: { sha: tip } },
  };
  const api = async (suffix) =>
    suffix === "branches/main"
      ? { commit: { sha: tip } }
      : comparisons[suffix.match(/^compare\/([a-f0-9]{40})\.\.\./u)[1]];
  await assertCommitOnMain(api, tip);
  await assertCommitOnMain(api, landed);
  for (const refused of [elsewhere, beyond]) {
    await expect(assertCommitOnMain(api, refused)).rejects.toThrow(
      "candidate commit is not on main",
    );
  }
});
// #367: a legacy list names every licence the package is under, so each must be allowed.
it("license check reads npm's legacy licenses array and verified records for the exact version only", () => {
  const verified = new Map([["verified@0.4.0", { license: "Apache-2.0", evidence: "x" }]]);
  const verdict = (key, metadata) => {
    try {
      checkLicense(componentLicenses(key, metadata, verified)[0]?.expression, key);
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
    verdict("verified@0.4.0", {}),
    verdict("verified@0.4.1", {}),
    verdict("verified@0.4.0", { license: "GPL-2.0" }),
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

// #1926: a licence correction covers one reviewed version; any other version of the package fails.
it("license correction applies to the reviewed version only, whatever another version declares", () => {
  const corrected = new Map([
    ["fixed@1.0.0", { declared: "LGPL-3.0", license: "LGPL-3.0-or-later", evidence: "x" }],
  ]);
  const verdict = (key, metadata) => {
    try {
      checkLicense(componentLicenses(key, metadata, new Map(), corrected)[0]?.expression, key);
      return "allowed";
    } catch (error) {
      return error.message.includes("review this version") ? "unreviewed" : "refused";
    }
  };
  expect([
    verdict("fixed@1.0.0", { license: "LGPL-3.0" }),
    verdict("fixed@1.0.1", { license: "LGPL-3.0-or-later" }),
    verdict("fixed@1.0.1", { license: "LGPL-3.0" }),
    verdict("fixed@1.0.1", { licenses: [{ type: "LGPL-3.0-or-later" }] }),
    verdict("fixed@1.0.1", { licenses: [{ type: "MIT" }] }),
    verdict("fixed@1.0.1", {}),
    verdict("fixed@1.0.0", { license: "MIT" }),
    verdict("fixed@1.0.0", {}),
    verdict("other@1.0.0", { license: "LGPL-3.0" }),
  ]).toEqual([
    "allowed",
    "unreviewed",
    "unreviewed",
    "unreviewed",
    "unreviewed",
    "unreviewed",
    "unreviewed",
    "unreviewed",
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

// #367: a fixed load-curve bound failed a slower runner that finished every point.
it("the load-curve bound scales with the host", () => {
  expect(
    [CALIBRATION_REFERENCE_MS / 2, CALIBRATION_REFERENCE_MS * 2].map(hostWallTimeBound),
  ).toEqual([600_000, 1_200_000]);
  // The bound reaches the fixture's native owner: a host twice as slow runs it under 1,200 s, not
  // the fixed 600 s that stopped it before; run on its own, the fixture keeps the base.
  const slow = hostWallTimeBound(CALIBRATION_REFERENCE_MS * 2);
  expect(fixtureWallTimeBound(fixtureEnvironment("/results", slow, {}))).toBe(1_200_000);
  expect(fixtureWallTimeBound({})).toBe(600_000);
});

// #994: every discovered tool follows the supported major, including future minor releases.
it("database tools accept PostgreSQL 18 minors and reject other majors for every tool", async () => {
  await inTemporary("clockgrove-postgres-policy-", async (directory) => {
    const tools = ["initdb", "pg_ctl", "postgres", "psql", "pg_config", "pg_dump", "pg_restore"];
    const toolVersion = (tool, version) =>
      writeFile(path.join(directory, tool), `#!/bin/sh\necho '${tool} (PostgreSQL) ${version}'\n`, {
        mode: 0o755,
      });
    const originalPath = process.env.PATH;
    try {
      process.env.PATH = directory;
      for (const version of ["18.6", "18.7"]) {
        await Promise.all(tools.map((tool) => toolVersion(tool, version)));
        expect(Object.keys(await discoverPostgresTools())).toEqual(tools);
      }
      for (const tool of tools) {
        for (const version of ["17.9", "19.0"]) {
          await toolVersion(tool, version);
          await expect(discoverPostgresTools()).rejects.toThrow(
            `PostgreSQL 18 is required; ${tool} reported: ${tool} (PostgreSQL) ${version}`,
          );
        }
        await toolVersion(tool, "18.7");
      }
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  });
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
    // Its first line; the lines after it name the V8 inside that same workerd.
    workerd: execFileSync(path.join(root, binary), ["--version"], { encoding: "utf8" }).split(
      "\n",
    )[0],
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
    schemas: ["clockgrove", "clockgrove_management"],
    tools: { ...tools, postgres: "postgres (PostgreSQL) 18.6", pgvector: "1.0.0" },
    storageLoss: {
      persistedOwners: ["world", "space", "actor-agent"],
      persistedFiles: 3,
      removedFiles: 3,
      absentBeforeRestart: true,
    },
    comparison: "exact-all-world-management-rows",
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
  for (const postgres of ["postgres (PostgreSQL) 18.6", "postgres (PostgreSQL) 18.7"]) {
    for (const pgvector of ["0.8.6", "0.8.7", "0.8.9", "1.0.0", "1.0.3"]) {
      const observed = proof(installed);
      Object.assign(observed.tools, { postgres, pgvector });
      expect(validateNativeRecoveryProof(observed, candidate, hash).tools).toEqual({
        ...installed,
        postgres,
        pgvector,
      });
    }
  }
  for (const postgres of ["postgres (PostgreSQL) 17.9", "postgres (PostgreSQL) 19.0"]) {
    const observed = proof(installed);
    observed.tools.postgres = postgres;
    expect(() => validateNativeRecoveryProof(observed, candidate, hash)).toThrow(
      "PostgreSQL 18 is required",
    );
  }
  for (const pgvector of ["0.7.4", "0.8.5", "0.9.0", "1.1.0"]) {
    const observed = proof(installed);
    observed.tools.pgvector = pgvector;
    expect(() => validateNativeRecoveryProof(observed, candidate, hash)).toThrow(
      "must be pgvector 1.0.x, or 0.8.6 or later in 0.8;",
    );
  }
  const earlier = { ...installed, wrangler: "4.156.2", miniflare: "5.20261102.0-beta" };
  expect(() => validateNativeRecoveryProof(proof(earlier), candidate, hash)).toThrow(
    "native recovery unsupported runtime/tool identity",
  );
});

// Wave 0 checklist (scripts/ci/wave0-exit-checklist.json): an item's pending fact and the receipt
// that can pass it travel with the item, so reordering or inserting items moves neither.
it("the Wave 0 checklist keys its special cases by item, not position", async () => {
  const { items } = JSON.parse(
    await readFile(path.join(root, "scripts/ci/wave0-exit-checklist.json"), "utf8"),
  );
  const candidate = { commit: "c", tree: "t", clean: false };
  const reordered = [{ item: "An inserted item.", owner: "W0-999" }, ...items.toReversed()];
  const entries = checklist(candidate, execution, [], [], reordered);
  expect(entries.map(({ item }) => item)).toEqual(reordered.map(({ item }) => item));
  const pendingOf = (prefix) => entries.find(({ item }) => item.startsWith(prefix)).pending;
  expect(pendingOf("Worker/DO composition route")).toBe("Hosted correlated staging route");
  expect(pendingOf("Runtime-local state can be destroyed")).toMatch(/genuine native runtime-local/);
  expect(pendingOf("Clean Linux bootstrap and recovery")).toMatch(/^Actual isolated disposal/);
  expect(pendingOf("An inserted item.")).toMatch(/acceptance for W0-999;/);
  const without = items.map(({ proof, ...rest }) =>
    proof === "local-recovery" ? rest : { proof, ...rest },
  );
  expect(() => validateExitChecklist(without)).toThrow("must carry proof local-recovery");
  const twice = items.map((entry) => ({ ...entry, proof: entry.proof ?? "native-recovery" }));
  expect(() => validateExitChecklist(twice)).toThrow("must carry proof native-recovery");
  expect(() => validateExitChecklist([{ item: "x", owner: "y", proof: "other" }])).toThrow(
    "unknown checklist proof other",
  );
});

it("freezes all 17 Wave 0 dispositions only with passing staging and candidate evidence", () => {
  const candidate = { commit: "c".repeat(40) };
  const run = {
    id: 12345,
    path: ".github/workflows/release.yml",
    event: "workflow_dispatch",
    head_repository: { full_name: "clockgrove/clockgrove" },
  };
  const job = {
    name: "staging / deploy",
    conclusion: "success",
    steps: [
      {
        name: "Prove the deployed environment (read-only plan and cloud suite)",
        conclusion: "success",
      },
    ],
  };
  const artifacts = { artifacts: [{ name: `deployment-staging-${candidate.commit}` }] };
  const staging = wave0StagingUrl(run, { jobs: [job] }, artifacts, candidate);
  expect(() =>
    wave0StagingUrl(run, { jobs: [{ ...job, steps: [] }] }, artifacts, candidate),
  ).toThrow("staging deployment and cloud suite must both pass");
  expect(() => wave0StagingUrl(run, { jobs: [job] }, artifacts, { commit: "d" })).toThrow(
    "staging run did not retain this candidate's deployment evidence",
  );
  const recovery = (artifact) => ({
    disposition: "passed",
    artifact,
    command: ["node"],
    digest: "d",
  });
  const qualification = {
    candidate,
    commands: canonicalCommands.map(([, command]) => ({
      command,
      status: "passed",
      outputDigest: "d",
    })),
    artifacts: canonicalCommands.map(([name]) => ({ path: `${name}.log`, digest: "d" })),
    nativeRecovery: { status: "passed", evidence: ["native-recovery.json"] },
    recovery: { status: "passed", evidence: ["local-recovery.json"] },
    wave0Checklist: [recovery("native-recovery.json"), recovery("local-recovery.json")],
  };
  const acceptance = { commit: candidate.commit, review: "review", reason: "historical timing" };
  const dispositions = wave0Dispositions(qualification, staging, acceptance);
  expect(dispositions).toHaveLength(17);
  expect(dispositions.map(({ disposition }) => disposition).sort()).toEqual([
    ...Array(3).fill("accepted"),
    ...Array(14).fill("passed"),
  ]);
  expect(() => wave0Dispositions(qualification, staging, { ...acceptance, commit: "d" })).toThrow(
    "maintainer acceptance candidate mismatch",
  );
  expect(() => wave0Dispositions({ ...qualification, artifacts: [] }, staging, acceptance)).toThrow(
    "Missing passing evidence for check",
  );
});

it("writes the Wave 0 manifest once with a sha256sum-readable digest", () =>
  inTemporary("wave0-manifest-", async (directory) => {
    const manifest = { wave: 0, candidate: { commit: "c".repeat(40) }, exitChecklist: [] };
    const { file, checksum } = await writeWave0Manifest(directory, manifest);
    expect(file).toBe(path.join(directory, "wave0-manifest.json"));
    const bytes = await readFile(file);
    expect(JSON.parse(bytes.toString("utf8"))).toEqual(manifest);
    const hex = createHash("sha256").update(bytes).digest("hex");
    expect(checksum).toBe(`sha256:${hex}`);
    expect(await readFile(path.join(directory, "wave0-manifest.json.sha256"), "utf8")).toBe(
      `${hex}  wave0-manifest.json\n`,
    );
    await expect(writeWave0Manifest(directory, { ...manifest, wave: 1 })).rejects.toMatchObject({
      code: "EEXIST",
    });
    expect((await readFile(file)).equals(bytes)).toBe(true);
  }));
