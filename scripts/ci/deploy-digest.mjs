import "../feature-lists.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { build } from "esbuild";
import { contractInventoryAt, contractVersion } from "../contract-drift.mjs";

// deploy.yml's commands, plus code loaded through subprocesses, NODE_OPTIONS and Vitest.
const entries = [
  "scripts/ci/select-candidate.mjs",
  "scripts/world-deploy.mjs",
  "scripts/infra-plan.mjs",
  "scripts/test-cloud.mjs",
  "scripts/ci/build.mjs",
  "scripts/ci/build-metadata.mjs",
  "scripts/database/migrate.mjs",
  "apps/runtime/src/cloudflare-entry.ts",
  "apps/runtime/local/mcp-fixture-entry.ts",
  "vitest.workspace.ts",
  "scripts/test-file-limit.mjs",
];

// Inputs read as data rather than imported, including the frozen workspace install.
const data = new Set([
  ".github/workflows/deploy.yml",
  "scripts/ci/toolchain.sh",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  ".pnpmfile.mjs",
  ".npmrc",
  "tsconfig.base.json",
  "scripts/ci/wave0-exit-checklist.json",
  "schemas/evidence-manifest.schema.json",
  "scripts/database/deployment-grants.sql",
  "scripts/database/research-grants.sql",
  "scripts/test-file-limit.json",
  "tests/test-tiers.json",
  "worlds/fixture/manifest.json",
  "infra/wrangler/ci.json",
  "infra/wrangler/mcp-fixture.json",
]);
const configuration = [
  /^(?:packages\/[^/]+|apps\/runtime|templates\/game-target)\/package\.json$/u,
  /^db\/migrations\/(?:releases\.json|[0-9]+(?:-[a-z0-9-]+)?\.sql)$/u,
  /^db\/schema\/[^/]+\.sql$/u,
  /^infra\/opentofu\/.*(?:\.tf(?:\.json)?|\.terraform\.lock\.hcl)$/u,
  /^infra\/environments\/.*\.json$/u,
  /^worlds\/fixture\/(?:deploy|resources)\/.*\.json$/u,
  // The media factory image built during deployment.
  /^scripts\/ci\/media-(?:image(?:-context)?|factory-(?:bundle|notices))\.mjs$/u,
  /^LICENSES\/.+\.txt$/u,
  /^packages\/create-clockgrove\/release\/notices\/.+$/u,
  /^apps\/media-factory\/(?:Dockerfile|clockgrove-media|container\.mjs|runner\.mjs|package\.json|NOTICE\.md|release\/.+|licenses\/.+|src\/.+)$/u,
];

// Vitest resolves one config per packages/* project before filtering to cloud.
const projectConfigs = ["vitest.config", "vite.config"].flatMap((name) =>
  ["ts", "mts", "cts", "js", "mjs", "cjs"].map((extension) => `${name}.${extension}`),
);

function* workspaceConfigs(files) {
  const tracked = new Set(files);
  const directories = new Set();
  for (const file of files) {
    const directory = file.match(/^packages\/[^/]+\//u)?.[0];
    if (directory) directories.add(directory);
  }
  for (const directory of directories) {
    const config = projectConfigs.find((name) => tracked.has(directory + name));
    if (config) yield directory + config;
  }
}

// A root test's own tier header (scripts/test-tiers.mjs, which the release fixture does not copy).
const TIER_HEADER = "^//\\s*test-(tier|seconds|claim|reason):";
const ROOT_TEST = /^tests\/.*\.test\.[cm]?[jt]sx?$/u;

/** Each root test's leading comment at `revision` when it holds a tier header, as `file\0lines`. */
function tierHeaders(root, revision) {
  const git = (args) =>
    spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const search = git(["grep", "-l", "-E", TIER_HEADER, revision, "--", "tests/"]);
  // git grep exits 1 when nothing matches.
  if (search.status !== 0 && search.status !== 1) throw new Error(search.stderr);
  return search.stdout
    .split("\n")
    .map((line) => line.slice(revision.length + 1))
    .filter((file) => ROOT_TEST.test(file))
    .map((file) => {
      const lines = git(["show", `${revision}:${file}`]).stdout.split("\n");
      const end = lines.findIndex((line) => !/^\s*(?:\/\/.*|#!.*)?$/u.test(line));
      return `${file}\0${lines.slice(0, end === -1 ? lines.length : end).join("\n")}`;
    });
}

export async function deployDigest(root, revision) {
  // The release build stamps package versions in place. Hash Git's ordered mode, blob and
  // path records so those writes and the commit identity never enter the comparison.
  const records = execFileSync("git", ["ls-tree", "-rz", revision], {
    cwd: root,
    encoding: "utf8",
  }).split("\0");
  const files = records.map((record) => record.slice(record.indexOf("\t") + 1));
  const { metafile } = await build({
    absWorkingDir: root,
    entryPoints: [
      ...entries,
      ...workspaceConfigs(files),
      ...files.filter((file) => /^tests\/cloud\/.*\.test\.mjs$/u.test(file)),
    ],
    tsconfig: "tsconfig.base.json",
    bundle: true,
    packages: "external",
    platform: "node",
    format: "esm",
    metafile: true,
    write: false,
    outdir: "out",
  });
  const inputs = new Set(Object.keys(metafile.inputs));
  for (const file of inputs) {
    const directory = file.match(/^(packages\/[^/]+|apps\/runtime|infra)\//u)?.[1];
    if (directory) inputs.add(`${directory}/tsconfig.json`);
  }
  const hash = createHash("sha256");
  for (const [index, file] of files.entries())
    if (inputs.has(file) || data.has(file) || configuration.some((pattern) => pattern.test(file)))
      hash.update(records[index]).update("\0");
  // A root test's own tier header is data like tests/test-tiers.json (scripts/test-tiers.mjs).
  for (const header of tierHeaders(root, revision)) hash.update(header).update("\0");
  // Admission's evidence names the contract version, which changes only with a contract's meaning.
  hash.update(contractVersion(await contractInventoryAt(root, revision))).update("\0");
  return hash.digest("hex");
}
