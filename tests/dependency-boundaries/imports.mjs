// test-tier: 1
// test-seconds: 4
// test-claim: Each dependency boundary rejects the same forbidden edge as a type and a value.
// test-reason: Run the installed dependency-cruiser CLI with the repository configuration.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { forbidden } from "../../dependency-cruiser.config.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const persistence = "packages/persistence/src/probe.ts";
const domain = "packages/domain/src/index.ts";
const application = "packages/application/src/index.ts";
const kernel = "packages/kernel/src/probe.ts";
const client = "packages/client/src/probe.ts";
const adapter = "packages/persistence/src/index.ts";

// Bare external specifiers stay unresolved, as they do for absent forbidden packages.
const cases = [
  ["in-page-host-has-no-server-dependencies", client, adapter],
  ["no-platform-to-world", kernel, "worlds/example/index.ts"],
  ["random-upstream-confined-to-adapter", kernel, "pure-rand"],
  ["random-adapter-depends-only-inward", "packages/kernel/src/random.ts", application],
  ["postgres-driver-confined-to-runtime-adapter", persistence, "pg"],
  ["no-authentication-sdk", persistence, "better-auth"],
  ["no-renderer-libraries", persistence, "react"],
  ["no-production-to-testkit", persistence, "packages/testkit/src/index.ts"],
  ["domain-depends-only-inward", "packages/domain/src/probe.ts", application],
  ["kernel-depends-only-inward", kernel, application],
  ["domain-kernel-have-no-io-or-provider-imports", kernel, "openai"],
  ["simulator-depends-only-inward", "packages/simulator/src/probe.ts", application],
  ["cli-depends-only-inward", "packages/simulator/cli/probe.ts", application],
  ["pure-packages-cannot-mint-trusted-context", kernel, "packages/contracts/src/trusted.ts"],
  ["world-pack-sdk-depends-only-inward", "packages/world-pack-sdk/src/probe.ts", application],
  ["client-depends-only-on-contracts", client, application],
  ["text-client-uses-only-client-sdk", "packages/client/text/probe.ts", application],
  ["application-defines-persistence-ports", "packages/application/src/probe.ts", adapter],
  ["application-depends-only-inward", "packages/application/src/probe.ts", client],
  ["persistence-no-outward-imports", persistence, kernel],
  ["no-pendulum-dependencies", persistence, "pendulum"],
  ["contracts-have-no-outward-dependencies", "packages/contracts/src/probe.ts", application],
];
const domainRule = "persistence-points-inward";
assert.deepEqual(
  new Set(forbidden.map(({ name }) => name)),
  new Set([...cases.map(([name]) => name), domainRule]),
);

for (const kind of ["type", "value"]) {
  const cwd = mkdtempSync(path.join(tmpdir(), "dependency-imports-"));
  try {
    copyFileSync("tsconfig.base.json", path.join(cwd, "tsconfig.base.json"));
    const files = new Map();
    for (const [index, [, from, to]] of [...cases, [domainRule, persistence, domain]].entries()) {
      let specifier = to;
      if (to.endsWith(".ts")) {
        files.set(to, files.get(to) ?? "export class Probe {}\n");
        specifier = path.posix.relative(path.posix.dirname(from), to).replace(/\.ts$/u, ".js");
      }
      const source = files.get(from) ?? "export class Probe {}\n";
      files.set(
        from,
        source +
          `import ${kind === "type" ? "type " : ""}{ Probe as P${index} } from "${specifier}";\n`,
      );
    }
    for (const [file, text] of files) {
      mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
      writeFileSync(path.join(cwd, file), text);
    }
    const result = spawnSync(
      path.join(root, "node_modules/.bin/depcruise"),
      [
        "--config",
        path.join(root, "dependency-cruiser.config.mjs"),
        "--output-type",
        "json",
        "packages",
      ],
      { cwd, encoding: "utf8" },
    );
    if (result.error) throw result.error;
    assert(result.stdout, result.stderr);
    const {
      modules,
      summary: { violations },
    } = JSON.parse(result.stdout);
    for (const [name, from, to] of cases) {
      assert(
        violations.some((v) => v.rule.name === name && v.from === from && v.to === to),
        `${kind} import ${from} -> ${to} must break ${name}`,
      );
    }
    const edge = modules
      .find((m) => m.source === persistence)
      .dependencies.find((d) => d.resolved === domain);
    assert.equal(edge.dependencyTypes.includes("type-only"), kind === "type");
    assert.deepEqual(
      violations.filter((v) => v.from === persistence && v.to === domain).map((v) => v.rule.name),
      kind === "type" ? [] : [domainRule],
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
console.log(
  `${cases.length} forbidden imports rejected as types and values. Persistence takes only domain types.`,
);
