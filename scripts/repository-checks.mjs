import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import "./feature-lists.mjs";
import { baseCommit } from "./check-test-budget.mjs";
import { writeSourceLists } from "./source-lists.mjs";

const root = path.resolve(import.meta.dirname, "..");
const standalone = {
  kinds: ["./check-world-kinds.mjs", "checkWorldKinds"],
  browser: ["./check-browser-tests.mjs", "checkBrowserTests"],
  determinism: ["./check-determinism.mjs", "checkDeterminism"],
  terms: ["./check-doc-terms.mjs", "checkDocumentTerms"],
  infrastructure: ["../infra/check-configuration.mjs", "checkInfrastructure"],
  features: ["./check-feature-lists.mjs", "checkFeatureLists"],
  merges: ["./check-feature-merges.mjs", "checkFeatureMerges"],
  membership: ["./check-membership-in-force.mjs", "checkMembershipInForce"],
  accounting: ["./check-model-accounting.mjs", "checkModelAccounting"],
  retention: ["./check-retention.mjs", "checkRetention"],
  commands: ["./check-runtime-commands.mjs", "checkRuntimeCommands"],
  scripts: ["./check-script-test-files.mjs", "checkScriptTestFiles"],
  secrets: ["./check-secrets.mjs", "checkRepositorySecrets"],
  inputs: ["./check-task-inputs.mjs", "checkTaskInputs"],
  budget: ["./check-test-budget.mjs", "checkTestBudget"],
  releases: ["./database/check-releases.mjs", "checkSchemaReleases"],
  scene: ["./scene-connection-schema.mjs", "checkSceneConnectionSchema"],
};
const code = "**/*.{ts,tsx,mts,mtsx,cts,ctsx,js,jsx,mjs,mjsx,cjs,cjsx}";
const manifests = "{apps,packages}/**/package.json";
const lists = ["scripts/feature-lists.mjs", "scripts/source-lists.mjs"];
const graph = [
  "dependency-cruiser.config.mjs",
  ...lists,
  "tsconfig.base.json",
  manifests,
  ...[code, "**/*.json"].map((pattern) => "{apps,packages,tests/dependency-boundaries}/" + pattern),
];
const infra = [
  "infra/check-configuration.mjs",
  "infra/environment-schema.ts",
  "infra/mcp-apps-schema.ts",
  "scripts/world/repository.mjs",
  "scripts/check-secrets.mjs",
  "apps/runtime/src/cloudflare-entry.ts",
];
const supply = ["scripts/supply-chain.mjs", "scripts/check-secrets.mjs"];
const browser = "scripts/check-browser-tests.mjs";
const budget = "scripts/check-test-budget.mjs";
const base = "CONTRACT_BASE_COMMIT";
const names = "CHECK_PATHS";
const compiler = "CHECK_COMPILER";
const schema = "db/schema/**";
const runtime = "apps/runtime/src/" + code;
const contracts = ["scripts/contract-drift.mjs", budget];
const sources = ["packages/*/src/" + code, manifests, "tsconfig.base.json", ...lists];
const pure = [
  "packages/{contracts,domain,kernel,world-pack-sdk,simulator}/src/" + code,
  manifests,
  "tsconfig.base.json",
  ...lists,
];
const pass = [
  "pnpm_config_verify_deps_before_run",
  "pnpm_config_offline",
  "TMPDIR",
  "GITHUB_ACTIONS",
  "GITHUB_EVENT_NAME",
  "TURBO_CACHE",
  "GITHUB_STEP_SUMMARY",
];
const tasks = {
  accounting: [[runtime, browser, "scripts/feature-lists.mjs"]],
  biome: [
    [
      "biome.jsonc",
      "turbo.json",
      "tsconfig.base.json",
      "vitest.workspace.ts",
      "vitest.config.ts",
      "dependency-cruiser.config.mjs",
      ".pnpmfile.mjs",
      "{packages,apps,templates,tests,scripts}/**/*.{ts,tsx,mjs,json}",
    ],
  ],
  browser: [[code]],
  budget: [
    [
      "**/*.{ts,tsx,mjs,js,sql}",
      "scripts/test-budget.json",
      "**/test-tiers.json",
      ".gitattributes",
    ],
    [base, "CHECK_UNTRACKED", "GITHUB_EVENT_NAME"],
  ],
  commands: [["scripts/ci/wave3-runtime-commands.json"], ["CHECK_RUNTIME_TESTS"]],
  compiler: [[], [compiler]],
  contracts: [
    [
      ...contracts,
      "scripts/contract-vocabulary.mjs",
      "packages/contracts/src/**/*.ts",
      "packages/client/src/{scene-stream,world-client}.ts",
      "docs/protocols/scene-protocol.md",
      ".gitattributes",
    ],
    [base],
  ],
  dependencies: [graph],
  determinism: [
    [...pure, "scripts/rule-proofs.mjs", "packages/kernel/test/negative-boundaries/*.txt"],
    [compiler],
  ],
  environment: [
    [
      ...infra,
      "scripts/check-env-examples.mjs",
      ".env.example",
      ".dev.vars.example",
      "docs/runbooks/infrastructure.md",
    ],
  ],
  features: [
    [
      ...sources,
      runtime,
      "packages/simulator/cli/typescript-hooks.mjs",
      schema,
      "docs/protocols/mcp/play/*.md",
    ],
  ],
  fixtures: [graph],
  infrastructure: [[...infra, "worlds/fixture/**/*.json", "infra/**/*.json"]],
  inpage: [graph],
  inputs: [
    [
      code,
      "**/*.{json,jsonc}",
      "pnpm-workspace.yaml",
      "docs/protocols/realtime-projection.md",
      ".github/workflows/cave-playtest.yml",
      "docs/runbooks/testing.md",
    ],
    [names, compiler],
  ],
  kinds: [["{apps,packages}/*/src/**/*.ts", "scripts/world-kinds/**", browser, schema]],
  links: [["$TURBO_DEFAULT$"], [names]],
  manifests: [[manifests, ...supply]],
  membership: [[schema]],
  merges: [
    [
      "packages/{contracts,domain,kernel,world-pack-sdk}/**",
      "tsconfig.base.json",
      ".gitignore",
      ...lists,
      "examples/world-packs/weather-rain-shelter.json",
      "worlds/fixture/resources/policies/visitors.json",
    ],
    [compiler],
  ],
  pages: [["scripts/check-doc-pages.mjs", "**/*.md"]],
  provenance: [["provenance.json", ...supply], [names]],
  providers: [
    [
      "packages/contracts/src/" + code,
      "packages/contracts/**/*.json",
      "dependency-cruiser.config.mjs",
      "tsconfig.base.json",
      ...lists,
    ],
  ],
  releases: [
    [
      "scripts/database/**/*.mjs",
      "scripts/lib/**/*.mjs",
      budget,
      schema,
      "db/migrations/**",
      ".gitattributes",
    ],
    [base],
  ],
  retention: [[schema, "db/retention.json", "apps/runtime/src/private-game-store.ts"]],
  scene: [
    [
      "packages/contracts/schema/**/*.mjs",
      "docs/protocols/scene-connection.schema.json",
      "packages/contracts/src/scene-versions.ts",
      "packages/contracts/src/scene-wire.generated.ts",
    ],
    ["CHECK_LICENSE"],
  ],
  scripts: [["pnpm-workspace.yaml", "**/package.json", "**/*.mjs", "**/*.test.*"]],
  secrets: [["$TURBO_DEFAULT$"], ["CHECK_TREE", "CHECK_INDEX", names]],
  syntax: [
    [code, "**/*.{json,css,txt}", schema, "scripts/fixtures/capability-boundaries/**"],
    [base, compiler],
  ],
  terms: [["**/*.md"]],
  trusted: [[...graph, "docs/protocols/shared-contracts.md"]],
};

// Turbo sees working files. These rules also read Git objects, path inventories
// (including deletions), or the actual installation behind the lockfile.
function environment() {
  const git = (...args) => execFileSync("git", args, { cwd: root, maxBuffer: 128 * 1024 * 1024 });
  const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const files = git("ls-files", "--cached", "--others", "--exclude-standard", "--deduplicate", "-z")
    .toString()
    .split("\0")
    .filter((file) => file && existsSync(file));
  const native = new URL(import.meta.resolve("@typescript/native/package.json"));
  const toolFiles = [
    "node_modules/.bin/tsc",
    native,
    new URL(JSON.parse(readFileSync(native)).bin.tsc, native),
    new URL(import.meta.resolve("typescript/package.json")),
  ];
  return {
    ...process.env,
    // The outer pnpm command owns installation. Concurrent task runners must never reinstall.
    pnpm_config_verify_deps_before_run: "false",
    [base]: baseCommit(root) ?? "",
    [names]: digest(files.sort().join("\0")),
    CHECK_RUNTIME_TESTS: digest(
      files
        .filter((file) => file.startsWith("apps/runtime/test/") && /\.test\.ts$/u.test(file))
        .sort()
        .join("\0"),
    ),
    CHECK_UNTRACKED: digest(
      git(
        "ls-files",
        "--others",
        "--exclude-standard",
        "-z",
        "--",
        "*.ts",
        "*.tsx",
        "*.mjs",
        "*.js",
        "*.sql",
      ),
    ),
    CHECK_TREE: git("rev-parse", "HEAD^{tree}").toString().trim(),
    CHECK_INDEX: digest(git("ls-files", "--stage", "-z")),
    CHECK_LICENSE: digest(readFileSync("node_modules/ajv/LICENSE")),
    [compiler]: digest(
      Buffer.concat([Buffer.from(process.version), ...toolFiles.map((file) => readFileSync(file))]),
    ),
  };
}

function configuration() {
  const entries = Object.entries(tasks).map(([name, [files, env = []]]) => {
    const module = standalone[name]?.[0];
    const inputs = [
      "scripts/repository-checks.mjs",
      "scripts/boundary-run.mjs",
      module ? path.posix.join("scripts", module) : "scripts/check-boundaries.mjs",
      ...files,
    ];
    if (!files.includes("$TURBO_DEFAULT$"))
      inputs.push(
        "!**/node_modules/**",
        "!**/.turbo/**",
        "!**/.git/**",
        "!**/dist/**",
        "!**/.wrangler/**",
      );
    return ["//#repo:" + name, { inputs, env, passThroughEnv: pass }];
  });
  const scripts = Object.keys(JSON.parse(readFileSync("package.json")).scripts).filter((name) =>
    name.startsWith("repo:"),
  );
  assert.deepEqual(scripts.sort(), entries.map(([key]) => key.slice(3)).sort());
  return { tasks: Object.fromEntries(entries) };
}

export function runChecks(selected = Object.keys(tasks)) {
  writeSourceLists(root);
  const directory = mkdtempSync(path.join(tmpdir(), "repository-checks-"));
  try {
    const config = path.join(directory, "turbo.json");
    writeFileSync(config, JSON.stringify(configuration()));
    const env = environment();
    const force = ["push", "merge_group"].includes(env.GITHUB_EVENT_NAME);
    const result = spawnSync(
      path.join(root, "node_modules/.bin/turbo"),
      [
        "run",
        ...selected.map((name) => "repo:" + name),
        "--root-turbo-json",
        config,
        "--cache-dir=.turbo/cache",
        "--continue=always",
        "--log-order=grouped",
        ...(force ? ["--force"] : []),
      ],
      { env, stdio: "inherit" },
    );
    if (result.error) throw result.error;
    if (result.status !== 0) {
      console.error(
        "Fix the diagnostics above. Rerun a failed rule with pnpm repo:<name>, then run pnpm check:repo.",
      );
      process.exitCode = result.status ?? 1;
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const name = process.argv[2];
  if (!name) runChecks();
  else if (standalone[name]) {
    const [module, fn] = standalone[name];
    await (await import(module))[fn](root, ...(name === "terms" ? ["docs/world-and-play.md"] : []));
  } else {
    const { runBoundary } = await import("./check-boundaries.mjs");
    await runBoundary(name);
  }
}
