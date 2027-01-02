// test-tier: 0
// test-seconds: 4
// test-claim: The package check rejects host JS, engine API misuse and strict-only engine errors.
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

it("rejects host JavaScript, an invalid engine call and an implicit any in the imported engine", () => {
  const root = path.resolve(import.meta.dirname, "../..");
  const scratch = mkdtempSync(path.join(tmpdir(), "check-host-"));
  const cwd = path.join(scratch, "packages/world-toolchain");
  try {
    symlinkSync(path.join(root, "node_modules"), path.join(scratch, "node_modules"), "dir");
    for (const file of [
      "tsconfig.base.json",
      "package.json",
      "scripts/check-package.mjs",
      "scripts/feature-lists.mjs",
      ...[
        "package.json",
        "release/check-host.mjs",
        "host.d.ts",
        "tsconfig.json",
        "tsconfig.node24.json",
        "tsconfig.host.node24.json",
      ].map((file) => `packages/world-toolchain/${file}`),
    ])
      cpSync(path.join(root, file), path.join(scratch, file));
    for (const file of ["src/cli.mjs", "test/example.ts"]) {
      mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
      writeFileSync(path.join(cwd, file), "export {};");
    }
    const engine = path.join(scratch, "scripts/engine.ts");
    writeFileSync(engine, "export function run(value: number) { return value; }");
    const host = path.join(scratch, "scripts/dev-world.mjs");
    const source = 'import { run } from "./engine.ts";\nexport const result = run(1);';
    writeFileSync(host, source);
    // Run the real script without asking pnpm to install a scratch workspace.
    const { scripts } = JSON.parse(readFileSync(path.join(cwd, "package.json"), "utf8"));
    const check = () =>
      spawnSync(scripts.check, {
        cwd,
        shell: true,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: path.join(root, "node_modules/.bin") + path.delimiter + process.env.PATH,
        },
      });
    const clean = check();
    expect(clean.status, clean.stderr).toBe(0);
    writeFileSync(host, source + "\nexport const bad = true.missing;");
    const js = check();
    expect(js.status).not.toBe(0);
    expect(js.stdout + js.stderr).toMatch(/dev-world\.mjs.*TS2339/u);
    writeFileSync(host, source);
    writeFileSync(
      engine,
      "export function run(value: string) { return value; }\nexport function broken(x) { return x; }",
    );
    const failed = check();
    const output = failed.stdout + failed.stderr;
    expect(failed.status, output).not.toBe(0);
    expect(output).toMatch(/dev-world\.mjs.*TS2345/u);
    expect(output).toMatch(/engine\.ts.*TS7006/u);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
