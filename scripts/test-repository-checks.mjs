// test-tier: 2
// test-seconds: 480
// test-claim: Each repository task rejects a defect after caching a clean result.
// test-reason: Two complete sets of repository checks need a disposable installation.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const append = (text) => (source) => source + "\n" + text + "\n";
const json = (patch) => (source) => JSON.stringify({ ...JSON.parse(source), ...patch });
const domain = "packages/domain/src/amounts.ts";
const violations = {
  accounting: [
    "apps/runtime/src/cache.ts",
    append("createModelGateway({ accounting: { record: () => undefined } });"),
    "discards model accounting",
  ],
  biome: ["scripts/cache.mjs", append("export const a=1"), "cache.mjs"],
  browser: [
    "scripts/cache.mjs",
    append('import "' + 'playwright";'),
    "the engine launches no browser",
  ],
  budget: ["tests/cache.test.ts", append("export {};"), "outside unitTestAreas"],
  commands: [
    "scripts/ci/wave3-runtime-commands.json",
    json({ commands: ["missing"] }),
    "neither a script nor removed",
  ],
  compiler: [
    "node_modules/.bin/tsc",
    () => "#!/bin/sh\necho broken-compiler >&2\nexit 1\n",
    "broken-compiler",
  ],
  contracts: [
    "packages/contracts/src/scene-protocol.ts",
    append("export type Cache = string;"),
    "scene protocol specification drift",
  ],
  dependencies: [domain, append('import "node:fs";'), "domain-depends-only-inward"],
  determinism: [domain, append("Date.now();"), "amounts.ts"],
  environment: [".env.example", append("# drift"), "differs from the generated"],
  features: ["docs/protocols/mcp/play/cache.md", append("# Cache"), "Each registered play tool"],
  fixtures: [
    "tests/dependency-boundaries/forbidden-product-to-testkit.ts",
    () => "export {};",
    "was not rejected",
  ],
  infrastructure: ["infra/wrangler/local.json", json({ main: "wrong.ts" }), "wrong.ts"],
  inpage: [
    "tests/dependency-boundaries/in-page-host/direct.ts",
    (source) => source.replace('import "node:fs";', ""),
    "direct.ts -> fs must be rejected",
  ],
  inputs: ["turbo.json", json({ globalDependencies: [] }), "Turbo task inputs"],
  kinds: [
    "apps/runtime/src/cache.ts",
    append("if (same(identity.town, identity.scope)) admit();"),
    "tests a world's kind",
  ],
  links: ["README.md", append("[cache](missing-cache.md)"), "missing-cache.md"],
  manifests: [
    "packages/domain/package.json",
    json({ optionalDependencies: { probe: "^1.0.0" } }),
    "requires exact stable version",
  ],
  membership: [
    "db/schema/cache.sql",
    append("SELECT * FROM clockgrove.world_memberships;"),
    "cache.sql",
  ],
  merges: ["examples/world-packs/weather-rain-shelter.json", () => "{}", "decodeWorldScenario"],
  pages: ["docs/protocols/mcp/cache.md", append("# Cache"), "last section"],
  provenance: ["provenance.json", () => "{}", "provenance inventory"],
  providers: [
    "packages/contracts/src/cache.ts",
    append('import "node:fs";'),
    "must not import I/O",
  ],
  releases: ["db/schema/cache.txt", append("unexpected"), "unexpected db/schema"],
  retention: ["db/retention.json", () => "{}", "has no retention statement"],
  scene: [
    "docs/protocols/scene-connection.schema.json",
    append(""),
    "scene connection schema drift",
  ],
  scripts: [
    "packages/domain/package.json",
    json({ scripts: { test: "vitest run test/cache.test.ts" } }),
    "names test/cache.test.ts",
  ],
  secrets: [
    "packages/domain/README.md",
    append("Bearer " + "x".repeat(24)),
    "secret-shaped value detected",
  ],
  syntax: ["scripts/ci/wave3-fault-matrix.json", json({ faults: [] }), "lists no faults"],
  terms: ["docs/runbooks/testing.md", append("**Seat:** a place in a game."), "defines a word"],
  trusted: [
    "docs/protocols/shared-contracts.md",
    (source) => source.replaceAll("pure-packages-cannot-mint-trusted-context", "removed"),
    "must name pure-packages",
  ],
};
const original = process.cwd();
const copy = mkdtempSync(path.join(tmpdir(), "repository-test-"));
const env = {
  ...process.env,
  GIT_LFS_SKIP_SMUDGE: "1",
  pnpm_config_offline: "true",
  CONTRACT_BASE_COMMIT: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  TURBO_CACHE: "local:rw",
  GITHUB_EVENT_NAME: "",
  TURBO_FORCE: "false",
  NO_COLOR: "1",
};
const tasks = Object.keys(violations);
function run(selected, misses, problem) {
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import {runChecks} from "./scripts/repository-checks.mjs";runChecks(${JSON.stringify(selected)})`,
    ],
    { env, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );
  const log = result.stdout + result.stderr;
  const found = (kind) =>
    [...log.matchAll(new RegExp("repo:([a-z]+): cache " + kind, "g"))]
      .map((match) => match[1])
      .sort();
  // Dependency-cruiser exits with its violation count. A signal is never a rejection.
  if (problem) assert(result.status > 0, log.slice(-5000));
  else assert.equal(result.status, 0, log.slice(-5000));
  assert.deepEqual(found("miss"), misses, log.slice(-5000));
  assert.deepEqual(
    found("hit"),
    selected.filter((name) => !misses.includes(name)),
  );
  if (problem) assert(log.includes(problem), problem + "\n" + log.slice(-5000));
}
function plant(file, change, verify) {
  const before = existsSync(file) ? readFileSync(file, "utf8") : undefined;
  try {
    const after = change(before ?? "");
    assert.notEqual(before, after, file);
    writeFileSync(file, after);
    verify();
  } finally {
    if (before === undefined) rmSync(file, { force: true });
    else writeFileSync(file, before);
  }
}
try {
  execFileSync("git", ["clone", "--quiet", "--shared", original, copy], { env });
  // Resolution checks follow real paths. Keep pnpm's relative links inside this copy.
  for (const dir of globSync(["node_modules", "{apps,packages,templates}/*/node_modules"]))
    execFileSync("cp", ["-a", dir, path.join(copy, dir)]);
  process.chdir(copy);
  for (const list of ["feature", "source"])
    execFileSync(process.execPath, ["scripts/" + list + "-lists.mjs"]);
  const manifest = JSON.parse(readFileSync("package.json"));
  assert.deepEqual(
    Object.keys(manifest.scripts)
      .filter((key) => key.startsWith("repo:"))
      .map((key) => key.slice(5))
      .sort(),
    tasks,
  );
  run(tasks, tasks);
  run(tasks, []);
  plant("scripts/cache.mjs", violations.browser[1], () =>
    plant("untracked.txt", violations.secrets[1], () => {
      for (const command of ["check:repo", "check"]) {
        const result = spawnSync("pnpm", [command], { env, encoding: "utf8" });
        const log = result.stdout + result.stderr;
        assert(result.status > 0, log.slice(-5000));
        for (const name of tasks) assert(log.includes("repo:" + name + ": cache "), name);
        assert(log.includes(violations.browser[2]), log.slice(-5000));
        assert(log.includes("untracked.txt: " + violations.secrets[2]), log.slice(-5000));
        assert.doesNotMatch(log, /@clockgrove\/[^:]+:check:/u);
      }
    }),
  );
  plant("README.md", append("<!-- test -->"), () =>
    run(tasks, ["links", "pages", "secrets", "terms"]),
  );
  plant("scripts/check-doc-terms.mjs", append("// change"), () => run(["terms"], ["terms"]));
  plant("scripts/check-doc-pages.mjs", append("// change"), () => run(["pages"], ["pages"]));
  plant("scripts/feature-lists.mjs", append("// change"), () =>
    run(["accounting"], ["accounting"]),
  );
  plant(
    "packages/contracts/src/scene-versions.ts",
    (source) => source.replace(/SCENE_PROTOCOL_VERSION = [0-9]+/u, "$& + 1"),
    () => run(["scene"], ["scene"], "scene connection schema drift"),
  );
  const failures = [];
  for (const [name, [file, change, problem]] of Object.entries(violations)) {
    try {
      plant(file, change, () => run([name], [name], problem));
    } catch (error) {
      console.error(name, error);
      failures.push(name);
      continue;
    }
    console.log(name, "rejected", file);
  }
  assert.deepEqual(failures, []);
} finally {
  process.chdir(original);
  rmSync(copy, { recursive: true, force: true });
}
